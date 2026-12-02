import type { PdfJs } from "../ui/host";

let loading: Promise<PdfJs> | undefined;

/**
 * pdf.js loads the first time a PDF is shown. Webviews can't start workers from resource URLs, so
 * the worker starts from a Blob URL. Every PDF shares it, and closing one leaves it running. The
 * legacy build is for the oldest supported VS Code, whose Chromium the standard one is too new for.
 */
export function loadPdfJs(): Promise<PdfJs> {
	loading ??= (async () => {
		const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
		const source = await (await fetch(new URL("pdf.worker.min.mjs", import.meta.url))).text();
		const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
		const worker = pdfjs.PDFWorker.create({ port: new Worker(url, { type: "module" }) });
		return { getDocument: ({ data }) => pdfjs.getDocument({ data, worker }) };
	})();
	return loading;
}
