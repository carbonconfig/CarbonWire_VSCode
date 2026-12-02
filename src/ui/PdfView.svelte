<script lang="ts">
	import { onMount } from "svelte";
	import type { PDFDocumentLoadingTask, PDFPageProxy } from "pdfjs-dist";
	import { uiHost } from "./host";

	let { data }: { data: Uint8Array } = $props();

	const MAX_PAGES = 500;

	let scroller: HTMLDivElement;
	let pagesEl: HTMLDivElement;
	let error = $state<string | undefined>();
	let pageCount = $state(0);

	onMount(() => {
		let cancelled = false;
		let task: PDFDocumentLoadingTask | undefined;
		const observer = new IntersectionObserver((entries) => {
			for (const entry of entries) {
				const canvas = entry.target as HTMLCanvasElement;
				if (entry.isIntersecting) void draw(canvas);
				else release(canvas);
			}
		}, { root: scroller, rootMargin: "100% 0px" });

		const pages = new Map<HTMLCanvasElement, PDFPageProxy>();
		const drawing = new WeakMap<HTMLCanvasElement, { cancel(): void }>();

		/** Pages are drawn when they scroll near the view, at the panel's width and the screen's pixel density. */
		async function draw(canvas: HTMLCanvasElement) {
			const page = pages.get(canvas);
			if (!page || canvas.dataset.drawn) return;
			canvas.dataset.drawn = "1";
			const ratio = window.devicePixelRatio || 1;
			const base = page.getViewport({ scale: 1 });
			const viewport = page.getViewport({ scale: (canvas.clientWidth / base.width) * ratio });
			canvas.width = viewport.width;
			canvas.height = viewport.height;
			const render = page.render({ canvas, viewport });
			drawing.set(canvas, render);
			await render.promise.catch(() => undefined);
		}

		/** Pages far from view give their pixels back, so long documents don't hold every page in memory. */
		function release(canvas: HTMLCanvasElement) {
			if (!canvas.dataset.drawn) return;
			drawing.get(canvas)?.cancel();
			delete canvas.dataset.drawn;
			canvas.width = 0;
			canvas.height = 0;
		}

		void (async () => {
			try {
				const pdfjs = await uiHost().loadPdfJs();
				if (cancelled) return;
				// PDF.js takes ownership of the buffer, so it gets a copy.
				task = pdfjs.getDocument({ data: data.slice() });
				const doc = await task.promise;
				if (cancelled) return;
				pageCount = doc.numPages;
				for (let n = 1; n <= Math.min(doc.numPages, MAX_PAGES) && !cancelled; n++) {
					const page = await doc.getPage(n);
					const { width, height } = page.getViewport({ scale: 1 });
					const canvas = document.createElement("canvas");
					canvas.className = "carbonwire-pdf-page";
					pagesEl.append(canvas);
					canvas.style.aspectRatio = `${width} / ${height}`;
					pages.set(canvas, page);
					observer.observe(canvas);
				}
			} catch (e) {
				if (!cancelled) error = `Couldn't show this PDF: ${e instanceof Error ? e.message : String(e)}`;
			}
		})();

		return () => {
			cancelled = true;
			observer.disconnect();
			void task?.destroy();
		};
	});
</script>

<div class="carbonwire-pdf" bind:this={scroller}>
	{#if error}
		<div class="carbonwire-muted carbonwire-response-placeholder">{error}</div>
	{:else if pageCount > MAX_PAGES}
		<div class="carbonwire-muted">Showing the first {MAX_PAGES} of {pageCount} pages.</div>
	{/if}
	<div class="carbonwire-pdf-pages" bind:this={pagesEl}></div>
</div>
