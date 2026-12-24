'use client';

import { useEffect, useRef, useState } from 'react';

const MAX_PAGES = 100;

/**
 * Renders a PDF with pdf.js, the same in every browser. The bytes are fetched
 * from the API and drawn to canvases, so the file itself never runs as a page
 * and every content response keeps its full sandbox. pdf.js loads only when a
 * PDF is opened.
 */
export function PdfPreview({ url, name }: { url: string; name: string }) {
  const container = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<string>('Loading…');

  useEffect(() => {
    let cancelled = false;
    const el = container.current;
    if (!el) return;
    el.replaceChildren();
    setStatus('Loading…');

    void (async () => {
      try {
        const pdfjs = await import('pdfjs-dist');
        pdfjs.GlobalWorkerOptions.workerSrc = new URL(
          'pdfjs-dist/build/pdf.worker.min.mjs',
          import.meta.url,
        ).toString();
        const data = await (await fetch(url, { credentials: 'same-origin' })).arrayBuffer();
        const doc = await pdfjs.getDocument({ data }).promise;
        if (cancelled) return;
        const pages = Math.min(doc.numPages, MAX_PAGES);
        setStatus(
          doc.numPages > MAX_PAGES
            ? `Showing ${MAX_PAGES} of ${doc.numPages} pages — download for the rest.`
            : '',
        );
        const width = Math.min(el.clientWidth || 900, 1000);
        for (let n = 1; n <= pages && !cancelled; n++) {
          const page = await doc.getPage(n);
          const base = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({
            scale: (width / base.width) * window.devicePixelRatio,
          });
          const canvas = document.createElement('canvas');
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          canvas.style.width = `${width}px`;
          canvas.setAttribute('role', 'img');
          canvas.setAttribute('aria-label', `${name}, page ${n} of ${doc.numPages}`);
          el.appendChild(canvas);
          await page.render({ canvas, viewport }).promise;
        }
      } catch {
        if (!cancelled) setStatus('This PDF couldn’t be displayed. You can still download it.');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [url, name]);

  return (
    <div className="pdf-preview">
      {status && <p className="pdf-status">{status}</p>}
      <div ref={container} className="pdf-pages" />
    </div>
  );
}
