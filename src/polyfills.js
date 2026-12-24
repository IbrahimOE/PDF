// Rüstet fehlende Browser-Funktionen für ältere iPads, iPhones und Android-Geräte nach.
// pdf.js setzt selbst in der „legacy“-Version Safari 17.4 voraus (z. B. Promise.withResolvers).
// Muss als Erstes geladen werden, im Hauptprogramm und im PDF-Worker.
import 'core-js/stable';

// Diese beiden Web-Funktionen enthält core-js nicht:

if (typeof AbortSignal !== 'undefined' && !AbortSignal.any) {
  AbortSignal.any = (signals) => {
    const controller = new AbortController();
    const list = [...signals];
    const abort = (e) => {
      list.forEach((s) => s.removeEventListener('abort', abort));
      controller.abort(e.target.reason);
    };
    const done = list.find((s) => s.aborted);
    if (done) controller.abort(done.reason);
    else list.forEach((s) => s.addEventListener('abort', abort));
    return controller.signal;
  };
}

// „for await“ über einen ReadableStream: Damit liest pdf.js den Text der Seiten.
if (typeof ReadableStream !== 'undefined' && !ReadableStream.prototype[Symbol.asyncIterator]) {
  ReadableStream.prototype[Symbol.asyncIterator] = async function* () {
    const reader = this.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield value;
      }
    } finally {
      reader.releaseLock();
    }
  };
}
