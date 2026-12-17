declare module '*.html?raw' {
  const html: string;
  export default html;
}

declare const __READER_FLAVOR__: 'full' | 'standalone' | undefined;
