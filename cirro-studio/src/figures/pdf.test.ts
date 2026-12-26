import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { beforeAll, expect, test } from "vitest";
import { pdfBlob } from "./export";

// What a browser has and the test environment doesn't: the app's files over fetch, fonts, and the size of a text.
beforeAll(() => {
  globalThis.fetch = async (url) => new Response(await readFile(join(process.cwd(), String(url))));
  globalThis.FontFace = class { load = async () => this; } as unknown as typeof FontFace;
  Object.defineProperty(document, "fonts", { value: new Set() });
  HTMLCanvasElement.prototype.getContext = () => null;
  Object.assign(SVGElement.prototype, { getBBox(this: SVGElement) { return { width: this.textContent!.length * 5 }; } });
});

const PAGE = { widthMm: 89, heightMm: 60 };
const figure = (texts: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="89mm" height="60mm" viewBox="0 0 252 170" font-family="Arial, Helvetica, sans-serif" font-size="7">${texts}</svg>`;

function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

// The PDF's texts in the order drawn, without spaces: a reader puts them in by the gaps, and the text
// sizes here are made up.
async function textsOf(blob: Blob) {
  const page = await (await getDocument({ data: await bytesOf(blob), fontExtraProperties: true }).promise).getPage(1);
  const { items } = await page.getTextContent({ disableNormalization: true });
  await page.getOperatorList();
  return items.flatMap((item) => ("str" in item && item.str.trim() ? [{ text: item.str.replaceAll(" ", ""), y: item.transform[5], font: page.commonObjs.get(item.fontName).name }] : []));
}
const drawn = async (texts: string) => textsOf(await pdfBlob(figure(texts), PAGE));

test.each(["−4", "−log10 adjusted p", "≤", "≥", "ρ", "α", "β", "Δ", "×", "±", "µ", "²", "₂", "→", "“", "”", "–", "é", "ł", "∞", "▲", "▼", "3′ UTR", "1.5 × 10⁻⁴", "10⁻¹⁰"])("a PDF says %s where the figure does", async (text) => {
  expect((await drawn(`<text x="10" y="20">${text}</text>`)).map((t) => t.text).join("")).toBe(text.replaceAll(" ", ""));
});

test.each([
  ["accents kept apart from their letters", "José_Muñoz".normalize("NFD"), "José_Muñoz"],
  ["invisible characters", "\u200eTP\u00ad53\u200d \ufeffG12D\ufe0f", "TP53G12D"],
  ["a non-breaking hyphen", "IL\u20112", "IL\u20102"],
  ["look-alikes", "\u223c2\u22c510 \u2a7d \u2a7e", "~2·10≤≥"],
])("a PDF shows a text with %s", async (_, text, shown) => {
  expect((await drawn(`<text y="20">${text}</text>`)).map((t) => t.text).join("")).toBe(shown);
});

test("a line break in a text is a space", async () => {
  const drawnTexts = async (text: string) => (await getDocument({ data: await bytesOf(await pdfBlob(figure(`<text y="20">${text}</text>`), PAGE)) }).promise).getPage(1).then((page) => page.getTextContent());
  expect((await drawnTexts("log2\nfold\tchange")).items).toMatchObject((await drawnTexts("log2 fold change")).items.map((item) => ("str" in item ? { str: item.str } : {})));
});

test.each([
  ["x\u0304 of 3", "\u25cc\u0304 (U+0304) in “x\u0304 of 3”"],
  ["ילד 12 control", "י (U+05D9), ל (U+05DC), ד (U+05D3) in “ילד 12 control”"],
])("a figure with %s, which jsPDF would misplace, makes no PDF", async (text, named) => {
  await expect(pdfBlob(figure(`<text y="20">${text}</text>`), PAGE)).rejects.toThrow(`The PDF can't show ${named}. Change the text`);
});

test("texts keep the figure's weight and slant", async () => {
  const texts = await drawn(`<text y="20" font-weight="600">Title</text><text y="30" font-weight="500">Axis</text><g font-style="italic"><text y="40">TP53</text></g><text y="50"><tspan font-style="italic" font-weight="bold">KRAS</tspan> G12D</text>`);
  expect(texts.map(({ text, font }) => [text, font])).toEqual([
    ["Title", "LiberationSans-Bold"], ["Axis", "LiberationSans"], ["TP53", "LiberationSans-Italic"], ["KRAS", "LiberationSans-BoldItalic"], ["G12D", "LiberationSans"],
  ]);
});

test("a shifted text with a character from the second font is shifted once", async () => {
  const [plain, raised, exponent] = await drawn(`<text x="10" y="20">10<tspan dy="-3">4⁻</tspan></text>`);
  expect([plain.text, raised.text, exponent.text]).toEqual(["10", "4", "⁻"]);
  expect(raised.y - plain.y).toBeCloseTo(3);
  expect(exponent.y).toBeCloseTo(raised.y);
});

test("a figure with characters that no font has makes no PDF", async () => {
  const svg = figure(`<text x="10" y="20">细胞 😀 1</text><text x="10" y="30">细胞 😀 1</text><text x="10" y="40">胞 2</text>`);
  await expect(pdfBlob(svg, PAGE)).rejects.toThrow("The PDF can't show 细 (U+7EC6), 胞 (U+80DE), 😀 (U+1F600) in “细胞 😀 1”, or some characters in 1 more text. Change the text, or use the SVG or PNG");
});
