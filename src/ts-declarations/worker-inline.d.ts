// Vite inline worker imports (the renderer bundle is injected as a string, so workers
// must be inlined as Blob URLs — ADR-0001 C5).
declare module '*?worker&inline' {
  const workerConstructor: {
    new (options?: { name?: string }): Worker;
  };
  export default workerConstructor;
}
