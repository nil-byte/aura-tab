// Ambient browser extension namespaces for TypeScript checkJs in scripts/platform/.
declare var chrome: any;
declare var browser: any;

interface Window {
    showSaveFilePicker?: (options?: any) => Promise<any>;
}
