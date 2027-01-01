import { PDFDocument, rgb } from 'pdf-lib';

export async function panelPdf() {
  const doc = await PDFDocument.create();
  const ink = rgb(0.02, 0.04, 0.09);
  for (const layout of ['cover', 'panels', 'panels', 'splash']) {
    const page = doc.addPage([600, 900]);
    if (layout !== 'panels') {
      page.drawRectangle({ width: 600, height: 900, color: ink });
      page.drawText(layout, { x: 80, y: 450, size: 42, color: rgb(1, 1, 1) });
      continue;
    }
    for (const [i, [x, y, width]] of [
      [24, 462, 264],
      [312, 462, 264],
      [24, 24, 552],
    ].entries()) {
      page.drawRectangle({
        x,
        y,
        width,
        height: 414,
        borderWidth: 5,
        borderColor: ink,
        color: rgb(0.18, 0.35, 0.45 + i / 6),
      });
      page.drawCircle({ x: x + 130, y: y + 105, size: 74, color: ink });
      page.drawEllipse({
        x: x + 130,
        y: y + 310,
        xScale: 98,
        yScale: 55,
        color: rgb(1, 1, 1),
        borderColor: ink,
        borderWidth: 3,
      });
      page.drawText(['Can you see it?', 'There!', 'A new moon.'][i], {
        x: x + 62,
        y: y + 305,
        size: 17,
        color: ink,
      });
    }
  }
  return Buffer.from(await doc.save());
}
