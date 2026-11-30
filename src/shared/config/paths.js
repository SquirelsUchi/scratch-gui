export const getPathToS3 = () =>
  process.env.IS_LOCAL_S3_REQUIRED === 'true' ? 'http://localhost:8099' : process.env.S3_PUBLIC;
