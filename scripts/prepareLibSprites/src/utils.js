import path from 'node:path';
import crypto from 'node:crypto';

export const md5 = (buffer) => crypto.createHash('md5').update(buffer).digest('hex');
export const prepareBase64 = (buffer) => 'data:image/png;base64,' + Buffer.from(buffer).toString('base64');
export const prepareBase64FromUrl = (url) => Buffer.from(url.split(',')[1], 'base64');

// Костюмы одного спрайта (файлы Имя1, Имя2, ... с одинаковым именем) должны быть в одном масштабе, иначе при смене костюма
// размер прыгает: если удвоение включилось хотя бы у одного, оно включается у всех.
export const stemOf = (file) => {
  const match = path
    .basename(file, path.extname(file))
    .normalize('NFC')
    .match(/^(.*?)\d+$/);
  return match ? match[1] : null;
};
