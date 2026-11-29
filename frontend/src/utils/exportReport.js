// Saving a report section as a picture (PNG) or an A4 PDF to send on LINE. Both rasterize the same element with
// html2canvas, so the file looks exactly like the page; the PDF is the picture cut into A4 pages, breaking between the
// blocks marked data-pdf-block where it can so a table row or a chart is not cut in half. Thai text needs no font in
// the PDF because the pages are pictures. Both libraries load only when a button is pressed.

const SCALE = 2;

// windowWidth is wide enough that the page's narrow-screen breakpoints do not apply: a file saved from a phone looks
// like the desktop. onClone(clonedElement) runs on the copy html2canvas lays out at that width, before it is drawn
async function renderCanvas(element, { windowWidth = 1100, onClone } = {}) {
  const { default: html2canvas } = await import('html2canvas');
  return html2canvas(element, {
    backgroundColor: '#ffffff',
    scale: SCALE,
    windowWidth,
    useCORS: true,
    onclone: (_doc, clonedElement) => { if (onClone) onClone(clonedElement); },
  });
}

function downloadDataUrl(dataUrl, filename) {
  const link = document.createElement('a');
  link.download = filename;
  link.href = dataUrl;
  link.click();
}

export async function exportElementAsPng(element, filename, options) {
  const canvas = await renderCanvas(element, options);
  downloadDataUrl(canvas.toDataURL('image/png'), filename);
}

// bottoms of the marked blocks, in canvas pixels from the top of the element
function blockBreaks(element) {
  const top = element.getBoundingClientRect().top;
  return [...element.querySelectorAll('[data-pdf-block]')]
    .map((el) => Math.round((el.getBoundingClientRect().bottom - top) * SCALE))
    .sort((a, b) => a - b);
}

export async function exportElementAsPdf(element, filename, options = {}) {
  // the blocks are measured on the laid-out copy that is drawn, not on the page (which may be a phone layout)
  let breaks = [];
  const canvas = await renderCanvas(element, { ...options, onClone: (clone) => { breaks = blockBreaks(clone); } });

  const { jsPDF } = await import('jspdf');
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const margin = 8;
  const pageWidth = pdf.internal.pageSize.getWidth() - margin * 2;
  const pageHeight = pdf.internal.pageSize.getHeight() - margin * 2;
  const pxPerMm = canvas.width / pageWidth;
  const pagePx = Math.floor(pageHeight * pxPerMm);

  let start = 0;
  let first = true;
  while (start < canvas.height - 1) {
    let end = Math.min(start + pagePx, canvas.height);
    if (end < canvas.height) {
      // end the page at the last block that fits, unless that leaves the page less than a third full
      const fit = breaks.filter((b) => b > start + pagePx / 3 && b <= end);
      if (fit.length > 0) end = fit[fit.length - 1];
    }
    const slice = document.createElement('canvas');
    slice.width = canvas.width;
    slice.height = end - start;
    const ctx = slice.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, slice.width, slice.height);
    ctx.drawImage(canvas, 0, start, canvas.width, end - start, 0, 0, canvas.width, end - start);
    if (!first) pdf.addPage();
    pdf.addImage(slice.toDataURL('image/jpeg', 0.92), 'JPEG', margin, margin, pageWidth, (end - start) / pxPerMm);
    first = false;
    start = end;
  }
  pdf.save(filename);
}
