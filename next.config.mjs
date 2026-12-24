/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  experimental: {
    serverComponentsExternalPackages: ["pdf-parse", "pdfjs-dist"],
    outputFileTracingIncludes: {
      "/api/transcript/upload": [
        "./node_modules/pdfjs-dist/legacy/build/**/*",
        "./node_modules/pdf-parse/dist/**/*",
      ],
      "/api/activities/upload": [
        "./node_modules/pdfjs-dist/legacy/build/**/*",
        "./node_modules/pdf-parse/dist/**/*",
      ],
    },
  },
};

export default nextConfig;
