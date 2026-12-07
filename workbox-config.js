module.exports = {
  globDirectory: "./dist",
  globPatterns: [
    "**/*.{ico,jpg,png,html,js,css,svg,woff2,ttf,webmanifest}"
  ],
  swSrc: "./src/sw.js",
  swDest: "./dist/sw.js",
  maximumFileSizeToCacheInBytes: 7000000, 
};
