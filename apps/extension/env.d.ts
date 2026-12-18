declare module '*.html?raw' {
  const html: string;
  export default html;
}

declare const __READER_FLAVOR__: 'full' | 'standalone' | undefined;
declare const __READER_DESIGN_TOKENS__: Record<string, Record<string, string>> | undefined;
declare const __READER_EN_MESSAGES__: Record<string, string> | undefined;
