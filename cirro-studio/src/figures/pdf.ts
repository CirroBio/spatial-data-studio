import { jsPDF } from "jspdf";
import { svg2pdf } from "svg2pdf.js";
import { UndrawableTextError, mmToPt } from "./export";
import liberationRegular from "./fonts/LiberationSans-Regular.ttf";
import liberationBold from "./fonts/LiberationSans-Bold.ttf";
import liberationItalic from "./fonts/LiberationSans-Italic.ttf";
import liberationBoldItalic from "./fonts/LiberationSans-BoldItalic.ttf";
import robotoMath from "./fonts/Roboto-math.ttf";

// jsPDF's built-in fonts hold only Western European characters, and it writes any other as wrong
// ones ("−4" as `"4`), so every text is set in an embedded font. Liberation Sans has the widths of
// Arial, which the figures are laid out for. Roboto's mathematical characters fill in for those
// Liberation lacks, such as the minus in 10⁻⁴.
// Each face is a family of its own, by its PostScript name: svg2pdf.js would give the weights and
// styles it has no name for, such as 600, to Times.
const FACES = {
  LiberationSans: liberationRegular,
  "LiberationSans-Bold": liberationBold,
  "LiberationSans-Italic": liberationItalic,
  "LiberationSans-BoldItalic": liberationBoldItalic,
  "Roboto-Regular": robotoMath,
};
type Face = keyof typeof FACES;
const FALLBACK: Face = "Roboto-Regular";
const BOLD_FROM = 600;

// Characters that neither font has, and ones they have that look and mean the same.
const LOOK_ALIKES: Record<string, string> = { "\u2011": "\u2010", "\u223c": "~", "\u22c5": "\u00b7", "\u2a7d": "\u2264", "\u2a7e": "\u2265" };
// jsPDF draws a combining mark beside its letter, and reverses a text that has Hebrew in it, even
// though the fonts have both.
const MISPLACED = /[\p{Mark}\p{Script=Hebrew}]/u;

// A text without its invisible characters, some of which the fonts draw, with each accent in one
// character with its letter (macOS keeps them apart in file names), and with a space for a line
// break, which svg2pdf.js would drop.
const drawable = (text: string): string =>
  text
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .normalize("NFC")
    .replace(/[\n\r\t]/g, " ")
    .replace(/./gu, (character) => LOOK_ALIKES[character] ?? character);

const fontFiles = new Map<Face, string>();

// A font's file as jsPDF takes it, a string of bytes. The page gets the font too, as svg2pdf.js
// measures text with the page's fonts.
async function fontFile(face: Face): Promise<string> {
  const known = fontFiles.get(face);
  if (known) return known;
  const response = await fetch(FACES[face]);
  if (!response.ok) throw new Error(`The font ${face} could not be read (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  document.fonts.add(await new FontFace(face, bytes).load());
  const file = Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
  fontFiles.set(face, file);
  return file;
}

const inherited = (el: Element | null, property: string): string =>
  el ? (el as SVGElement).style.getPropertyValue(property) || el.getAttribute(property) || inherited(el.parentElement, property) : "";

function faceOf(text: Element): Face {
  const weight = inherited(text, "font-weight");
  const bold = weight === "bold" || Number(weight) >= BOLD_FROM;
  const italic = inherited(text, "font-style") === "italic";
  return bold ? (italic ? "LiberationSans-BoldItalic" : "LiberationSans-Bold") : italic ? "LiberationSans-Italic" : "LiberationSans";
}

function setFace(text: SVGElement, face: Face) {
  text.style.setProperty("font-family", `"${face}"`);
  text.style.setProperty("font-weight", "normal");
  text.style.setProperty("font-style", "normal");
}

// Sets every text of the figure in the embedded fonts, a character its face lacks in the fallback.
async function setFonts(figure: SVGElement, doc: jsPDF) {
  const glyphs = new Map<Face, { characterToGlyph(code: number): number }>();
  const embed = async (face: Face) => {
    if (glyphs.has(face)) return;
    doc.addFileToVFS(`${face}.ttf`, await fontFile(face));
    doc.addFont(`${face}.ttf`, face, "normal");
    glyphs.set(face, doc.setFont(face, "normal").getFont().metadata);
  };
  // jsPDF looks characters up by UTF-16 code unit, so it finds none past U+FFFF.
  const covers = (face: Face, character: string) => !MISPLACED.test(character) && character.length === 1 && glyphs.get(face)!.characterToGlyph(character.charCodeAt(0)) > 0;

  const undrawable = new Map<string, Set<string>>();
  const texts = [...figure.querySelectorAll<SVGElement>("text, tspan")].map((el) => ({ el, face: faceOf(el) }));
  for (const { el, face } of texts) {
    await embed(face);
    setFace(el, face);
    const nodes = [...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE);
    for (const node of nodes) node.textContent = drawable(node.textContent!);
    if (nodes.every((node) => [...node.textContent!].every((character) => covers(face, character)))) continue;
    await embed(FALLBACK);
    // All of the element's texts go into tspans, since svg2pdf.js shifts a text beside a tspan again
    // by the element's dx and dy.
    for (const node of nodes) {
      const text = node.textContent!;
      const uncovered = new Set<string>();
      const runs: SVGElement[] = [];
      let last: Face | undefined;
      for (const character of text) {
        const runFace = covers(face, character) ? face : FALLBACK;
        if (!covers(runFace, character)) uncovered.add(character);
        if (runFace !== last) {
          const run = el.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "tspan");
          setFace(run, runFace);
          runs.push(run);
          last = runFace;
        }
        runs[runs.length - 1].textContent += character;
      }
      node.replaceWith(...runs);
      if (uncovered.size) undrawable.set(text.trim(), uncovered);
    }
  }
  if (undrawable.size) throw new UndrawableTextError(undrawable);
}

export async function writePdf(svg: string, widthMm: number, heightMm: number): Promise<Blob> {
  const width = mmToPt(widthMm);
  const height = mmToPt(heightMm);
  const doc = new jsPDF({ unit: "pt", format: [width, height], orientation: width > height ? "landscape" : "portrait", compress: true });
  const figure = new DOMParser().parseFromString(svg, "image/svg+xml").querySelector("svg");
  if (!figure) throw new Error("Figure SVG could not be parsed");
  await setFonts(figure, doc);
  await svg2pdf(figure, doc, { x: 0, y: 0, width, height });
  return doc.output("blob");
}
