// Hintergrund-Thread von pdf.js, ergänzt um die Nachrüstungen für ältere Browser.
import '../polyfills.js';
export { WorkerMessageHandler } from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
