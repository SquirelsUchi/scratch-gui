import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { MAX_SAVES_ITERATIONS, SCRATCH_ASPECT_RATIO, SCRATCH_HEIGHT, SCRATCH_WIDTH } from './config.js';
const require = createRequire(import.meta.url);
const { createCanvas, loadImage } = require('canvas');
import { md5, prepareBase64, prepareBase64FromUrl, stemOf } from './utils.js';

class ImageConverterHelper {
  pyOk = true;

  zlib13 = (buffer) => {
    if (!this.pyOk) return buffer;

    const PY = String.raw`
    import sys,struct,zlib
    d=sys.stdin.buffer.read();i=8;ch=[]
    while i<len(d):
        n,=struct.unpack('>I',d[i:i+4]);ch.append((d[i+4:i+8],d[i+8:i+8+n]));i+=12+n
    raw=zlib.decompress(b''.join(b for t,b in ch if t==b'IDAT'))
    c=zlib.compressobj(6,zlib.DEFLATED,15,8,1);z=c.compress(raw)+c.flush()
    mk=lambda t,b:struct.pack('>I',len(b))+t+b+struct.pack('>I',zlib.crc32(t+b)&0xffffffff)
    o=[d[:8]]
    for t,b in ch:
        if t==b'IDAT':continue
        if t==b'IEND':
            for k in range(0,len(z),8192):o.append(mk(b'IDAT',z[k:k+8192]))
        o.append(mk(t,b))
    sys.stdout.buffer.write(b''.join(o))
  `;

    try {
      return execFileSync('python3', ['-c', PY], { input: buffer, maxBuffer: 1 << 28 });
    } catch {
      this.pyOk = false;
      console.warn('python3 недоступен: PNG для SVG остаётся в байтах вашего node-canvas');
      return buffer;
    }
  };

  measure = async ({ file, SRC, AUTO_BELOW, TMP }) => {
    // ---- замер: нативный размер и решение об удвоении по каждому файлу ----
    const full = path.join(SRC, file);
    const isSvg = /\.svg$/i.test(file);
    let input;
    let nat;
    let rawW = 0,
      rawH = 0;
    if (isSvg) {
      const tmp = path.join(TMP, 'raw.png');
      execFileSync('rsvg-convert', [full, '-o', tmp]);
      input = fs.readFileSync(tmp);
      const raw = await loadImage(input);
      rawW = raw.width;
      rawH = raw.height;
      let canvas = createCanvas(raw.width, raw.height);
      canvas.getContext('2d').drawImage(raw, 0, 0);
      canvas = this.trimCanvas(canvas);
      nat = { width: canvas.width, height: canvas.height, canvas };
    } else {
      input = fs.readFileSync(full);
      const i = await loadImage(input);
      nat = { width: i.width, height: i.height };
    }
    const [sw, sh] = this.sizeRule(nat.width, nat.height, isSvg);
    const resized = sw !== nat.width || sh !== nat.height; // Scratch трогает файл только если размер меняется
    const small = nat.width <= SCRATCH_WIDTH && nat.height <= SCRATCH_HEIGHT; // мелкие получают удвоение правилом Scratch
    // SVG чуть больше сцены (собственный размер шире 480 и выше 360, но меньше 960x720): Scratch их не удваивает, а в библиотеке они вдвое крупнее
    const overStage =
      isSvg && rawW > SCRATCH_WIDTH && rawH > SCRATCH_HEIGHT && rawW < SCRATCH_WIDTH * 2 && rawH < SCRATCH_HEIGHT * 2;
    const auto = AUTO_BELOW > 0 && ((small && nat.width * nat.height <= AUTO_BELOW) || overStage) ? 1 : 0;
    return { isSvg, input, nat, sw, sh, resized, auto };
  };

  sizeRule = (width, height, round) => {
    if (width <= SCRATCH_WIDTH && height <= SCRATCH_HEIGHT) return [width * 2, height * 2];
    if (width <= SCRATCH_WIDTH * 2 && height <= SCRATCH_HEIGHT * 2) return [width, height];
    const r = width / height;
    const file = round ? Math.round : (x) => x;
    return r >= SCRATCH_ASPECT_RATIO
      ? [SCRATCH_WIDTH * 2, file((SCRATCH_WIDTH * 2) / r)]
      : [file(SCRATCH_HEIGHT * 2 * r), SCRATCH_HEIGHT * 2];
  };

  trimCanvas = (canvas) => {
    const canvasContext = canvas.getContext('2d');
    const { width: width, height: height } = canvas;
    const imageData = canvasContext.getImageData(0, 0, width, height).data;
    let newWIdth = width,
      newHeight = height,
      x2 = 0,
      y2 = 0,
      has = false;

    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++)
        if (imageData[(y * width + x) * 4 + 3] > 0) {
          if (x < newWIdth) newWIdth = x;
          if (x > x2) x2 = x;
          if (y < newHeight) newHeight = y;
          if (y > y2) y2 = y;
          has = true;
        }

    if (!has) return canvas;

    const tw = x2 - newWIdth + 1,
      th = y2 - newHeight + 1;
    const t = createCanvas(tw, th);
    t.getContext('2d').drawImage(canvas, newWIdth, newHeight, tw, th, 0, 0, tw, th);
    return t;
  };

  nearest = (image, newWidth, newHeight) => {
    // как scratchResize в вашем скрипте
    const canvas = createCanvas(newWidth, image.height);
    let canvasContext = canvas.getContext('2d');
    canvasContext.imageSmoothingEnabled = false;
    canvasContext.drawImage(image, 0, 0, canvas.width, canvas.height);

    const canvasWithNewHeight = createCanvas(newWidth, newHeight);
    canvasContext = canvasWithNewHeight.getContext('2d');
    canvasContext.imageSmoothingEnabled = false;
    canvasContext.drawImage(canvas, 0, 0, canvasWithNewHeight.width, canvasWithNewHeight.height);
    return canvasWithNewHeight;
  };
}

class ImageConverter {
  helper = null;
  TMP = null;

  constructor() {
    this.helper = new ImageConverterHelper();
  }

  setup = () => {
    const args = process.argv.slice(2);
    const parseOption = (flag, parameterValue) => {
      const i = args.indexOf(flag);
      return i >= 0 ? args[i + 1] : parameterValue;
    };
    const SRC = path.resolve(parseOption('--in', './assets'));
    const OUT = path.resolve(parseOption('--out', './library-assets'));
    const only = parseOption('--only', null);
    const AUTO_BELOW = Number(parseOption('--auto-below', 32000)); // нативная площадь, при которой добавляется удвоение

    const launch = { headless: true };
    if (parseOption('--executable', null)) launch.executablePath = parseOption('--executable', null);
    else if (parseOption('--channel', null)) launch.channel = parseOption('--channel', null);

    return { SRC, OUT, only, AUTO_BELOW, launch };
  };

  start = async () => {
    const { SRC, OUT, only, AUTO_BELOW, launch } = this.setup();

    fs.mkdirSync(OUT, { recursive: true });
    this.TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'libsync-'));

    const { browser, page } = await this.prepareImageBuildFunction({ launch });

    const { info, files } = await this.prepareFileInfo({ SRC, only, AUTO_BELOW });

    this.processFiles({ SRC, OUT, AUTO_BELOW, browser, page, info, files });
  };

  prepareImageBuildFunction = async ({ launch }) => {
    // ---- Chromium: кодирование PNG так, как это делает Scratch (canvas.toDataURL) ----
    const browser = await chromium.launch(launch);
    const page = await browser.newPage();
    await page.setContent('<html></html>');
    await page.evaluate(
      ({ MAX_SAVES_ITERATIONS, SCRATCH_WIDTH, SCRATCH_HEIGHT, SCRATCH_ASPECT_RATIO }) => {
        const load = (src) =>
          new Promise((resolve, reject) => {
            const image = new Image();
            image.onload = () => resolve(image);
            image.onerror = () => reject(new Error('не удалось декодировать PNG'));
            image.src = src;
          });

        const createCanvas = (width, height) => {
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          return canvas;
        };

        const resize = (image, newWidth, newHeight) => {
          // как BitmapAdapter.resize (дробные размеры canvas усекает)
          const canvas = createCanvas(newWidth, image.height);
          let canvasContext = canvas.getContext('2d');
          canvasContext.imageSmoothingEnabled = false;
          canvasContext.drawImage(image, 0, 0, canvas.width, canvas.height);

          const canvasWithNewHeight = createCanvas(newWidth, newHeight);
          canvasContext = canvasWithNewHeight.getContext('2d');
          canvasContext.imageSmoothingEnabled = false;
          canvasContext.drawImage(canvas, 0, 0, canvasWithNewHeight.width, canvasWithNewHeight.height);
          return canvasWithNewHeight;
        };

        const trim = (image) => {
          const canvas = createCanvas(image.width, image.height);
          const canvasContext = canvas.getContext('2d');
          canvasContext.drawImage(image, 0, 0);
          const { width: width, height: height } = canvas;

          const imageData = canvasContext.getImageData(0, 0, width, height).data;

          let newWidth = width;
          let newHeight = height;
          let x2 = -1;
          let y2 = -1;

          for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
              if (imageData[(y * width + x) * 4 + 3] > 0) {
                if (x < newWidth) newWidth = x;
                if (x > x2) x2 = x;
                if (y < newHeight) newHeight = y;
                if (y > y2) y2 = y;
              }
            }
          }

          if (x2 < 0) return canvas;

          const trimmedCanvas = createCanvas(x2 - newWidth + 1, y2 - newHeight + 1);
          trimmedCanvas
            .getContext('2d')
            .drawImage(
              canvas,
              newWidth,
              newHeight,
              trimmedCanvas.width,
              trimmedCanvas.height,
              0,
              0,
              trimmedCanvas.width,
              trimmedCanvas.height
            );
          return trimmedCanvas;
        };

        const sizeRule = (width, height, round) => {
          if (width <= SCRATCH_WIDTH && height <= SCRATCH_HEIGHT) return [width * 2, height * 2];
          if (width <= SCRATCH_WIDTH * 2 && height <= SCRATCH_HEIGHT * 2) return [width, height];

          const aspectRatio = width / height;
          const processSize = round ? Math.round : (x) => x;
          return aspectRatio >= SCRATCH_ASPECT_RATIO
            ? [SCRATCH_WIDTH * 2, processSize((SCRATCH_WIDTH * 2) / aspectRatio)]
            : [processSize(SCRATCH_HEIGHT * 2 * aspectRatio), SCRATCH_HEIGHT * 2];
        };

        window.build = async ({ url, isSvg, extra, fit, scale }) => {
          let image = await load(url);
          let localUrl = url;

          if (isSvg) {
            localUrl = trim(image).toDataURL();
            image = await load(localUrl);
          }

          const [newWidth, newHeight] = sizeRule(image.width, image.height, isSvg);
          let currentImage = image;

          if (newWidth !== image.width || newHeight !== image.height) {
            localUrl = resize(image, newWidth, newHeight).toDataURL();
            currentImage = await load(localUrl);
          }

          for (let i = 0; i < extra; i++) {
            localUrl = resize(currentImage, currentImage.width * 2, currentImage.height * 2).toDataURL();
            currentImage = await load(localUrl);
          }

          if (scale < 1) {
            // общий коэффициент группы (костюмы одного спрайта): тот же nearest, размер округляется
            const fittedWidth = Math.min(SCRATCH_WIDTH * 2, Math.max(1, Math.round(currentImage.width * scale)));
            const fittedHeight = Math.min(SCRATCH_HEIGHT * 2, Math.max(1, Math.round(currentImage.height * scale)));
            localUrl = resize(currentImage, fittedWidth, fittedHeight).toDataURL();
            currentImage = await load(localUrl);
          } else if (fit && (currentImage.width > SCRATCH_WIDTH * 2 || currentImage.height > SCRATCH_HEIGHT * 2)) {
            // вписываем в 960x720 как Scratch (nearest; у SVG дробные размеры округляются)
            const aspectRatio = currentImage.width / currentImage.height;
            const processSize = isSvg ? Math.round : (x) => x;
            const [fittedWidth, fittedHeight] =
              aspectRatio >= SCRATCH_ASPECT_RATIO
                ? [SCRATCH_WIDTH * 2, processSize((SCRATCH_WIDTH * 2) / aspectRatio)]
                : [processSize(SCRATCH_HEIGHT * 2 * aspectRatio), SCRATCH_HEIGHT * 2];
            localUrl = resize(currentImage, fittedWidth, fittedHeight).toDataURL();
            currentImage = await load(localUrl);
          }

          let fixed = false; // пересохранения до неподвижной точки (так Scratch кодирует PNG)
          for (let saveIteration = 0; saveIteration < MAX_SAVES_ITERATIONS; saveIteration++) {
            const canvas = createCanvas(currentImage.width, currentImage.height);
            canvas.getContext('2d').drawImage(currentImage, 0, 0);
            const base64Image = canvas.toDataURL();
            const same = base64Image === localUrl;
            localUrl = base64Image;
            currentImage = await load(localUrl);

            if (same) {
              fixed = true;
              break;
            }
          }

          return { localUrl, width: currentImage.width, height: currentImage.height, fixed };
        };
      },
      { MAX_SAVES_ITERATIONS, SCRATCH_WIDTH, SCRATCH_HEIGHT, SCRATCH_ASPECT_RATIO }
    );

    return { browser, page };
  };

  prepareFileInfo = async ({ SRC, only, AUTO_BELOW }) => {
    const allFiles = fs
      .readdirSync(SRC)
      .filter((file) => /\.(svg|png)$/i.test(file))
      .sort();
    const files = allFiles.filter((file) => !only || file.includes(only));
    const info = new Map();
    for (const file of allFiles) {
      try {
        info.set(file, await this.helper.measure({ file, SRC, AUTO_BELOW, TMP: this.TMP }));
      } catch (e) {
        /* ошибку покажет основной цикл */
      }
    }

    const groups = new Map();
    for (const [file] of info) {
      const baseFileGroupName = stemOf(file);
      if (baseFileGroupName === null) continue;
      if (!groups.has(baseFileGroupName)) groups.set(baseFileGroupName, []);
      groups.get(baseFileGroupName).push(file);
    }

    for (const members of groups.values()) {
      if (members.length < 2 || !members.some((file) => info.get(file).auto)) continue;
      for (const file of members) info.get(file).auto = 1;
    }

    // То же с вписыванием в 960x720: коэффициент берётся один на группу (наименьший из нужных), чтобы костюмы одного спрайта
    // остались в одном масштабе относительно друг друга.
    for (const members of groups.values()) {
      if (members.length < 2) continue;
      const scaleValue = Math.min(
        1,
        ...members.map((file) => {
          const { sw, sh, auto } = info.get(file);
          return Math.min((SCRATCH_WIDTH * 2) / (sw * 2 ** auto), (SCRATCH_HEIGHT * 2) / (sh * 2 ** auto));
        })
      );
      if (scaleValue < 1) for (const file of members) info.get(file).scale = scaleValue;
    }

    return { info, files };
  };

  processFiles = async ({ SRC, OUT, AUTO_BELOW, browser, page, info, files }) => {
    const rows = [];
    const lib = [];
    const seen = new Set();
    for (const file of files) {
      const isSvg = /\.svg$/i.test(file);
      const name = path.basename(file, path.extname(file)).normalize('NFC');
      try {
        if (!info.has(file)) await this.helper.measure({ file, SRC, AUTO_BELOW, TMP: this.TMP }); // повторит ошибку замера для отчёта
        const { input, nat, sw, sh, resized, auto, scale = 1 } = info.get(file);
        const extra = auto;
        const needsFit = scale < 1 || sw * 2 ** extra > SCRATCH_WIDTH * 2 || sh * 2 ** extra > SCRATCH_HEIGHT * 2; // после удвоения не помещается в 960x720
        let buffer, width, height, via;

        if (isSvg && extra === 0 && !needsFit) {
          // ваш исходный скрипт: node-canvas, затем zlib 1.3
          const image = await loadImage(nat.canvas.toBuffer());
          const finalContext = resized ? this.helper.nearest(image, sw, sh) : nat.canvas;
          buffer = this.helper.zlib13(finalContext.toBuffer('image/png'));
          width = finalContext.width;
          height = finalContext.height;
          via = 'svg: скрипт (node-canvas + zlib 1.3)';
        } else if (!isSvg && !resized && extra === 0 && !needsFit) {
          buffer = input;
          const image = await loadImage(input);
          width = image.width;
          height = image.height;
          via = 'png: как есть (Scratch не перекодирует)';
        } else {
          const result = await page.evaluate((a) => window.build(a), {
            url: prepareBase64(input),
            isSvg,
            extra,
            fit: needsFit,
            scale
          });
          buffer = prepareBase64FromUrl(result.localUrl);
          width = result.width;
          height = result.height;
          via = `${isSvg ? 'svg' : 'png'}: Chromium${extra ? ` + ${extra} удвоение` : ''}${scale < 1 ? ` + общий масштаб группы x${scale.toFixed(3)}` : needsFit ? ' + вписано в 960x720' : ''}${result.fixed ? '' : ' (байты не вышли на неподвижную точку)'}`;
        }

        const hash = md5(buffer);
        const dst = path.join(OUT, `${hash}.png`);
        if (!fs.existsSync(dst)) fs.writeFileSync(dst, buffer);
        if (!seen.has(hash)) {
          seen.add(hash);
          lib.push({
            name,
            tags: [],
            assetId: hash,
            bitmapResolution: 2,
            dataFormat: 'png',
            md5ext: `${hash}.png`,
            rotationCenterX: width / 2,
            rotationCenterY: height / 2
          });
        }
        rows.push({ file: file, name, assetId: hash, size: `${width}x${height}`, via });
        console.log(`OK   ${file.padEnd(30)} ${hash} ${String(width + 'x' + height).padEnd(10)} ${via}`);
      } catch (e) {
        rows.push({ file: file, error: e.message });
        console.log(`ERR  ${file}: ${e.message}`);
      }
    }
    await browser.close();
    fs.rmSync(this.TMP, { recursive: true, force: true });
    fs.writeFileSync(path.join(OUT, 'library.json'), JSON.stringify(lib, null, 2));
    fs.writeFileSync(path.join(OUT, 'library-report.json'), JSON.stringify(rows, null, 2));
    const bad = rows.filter((r) => r.error).length;
    console.log(
      `\nготово: ${rows.length - bad} из ${rows.length}; ассетов в library.json: ${lib.length}\n${path.join(OUT, 'library.json')}`
    );
    process.exit(bad ? 1 : 0);
  };
}

const imageConverter = new ImageConverter();
await imageConverter.start();
