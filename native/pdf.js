/**
 * Writes the tailored resume and the cover letter as PDFs, using the standard
 * Helvetica fonts every PDF reader has, so there's nothing to install. The text
 * is real text in reading order, which applicant tracking systems can parse.
 *
 *   resumePdf({ name, contact: [..], summary, sections: [{ heading, items: [{ title, org, location, dates, bullets }], lines }] })
 *   coverPdf({ name, contact: [..], date, company, title, paragraphs: [..] })
 * Both return a Buffer.
 */
'use strict';

const PAGE = { w: 612, h: 792 }; // US Letter, in points
const REGULAR = 'F1', BOLD = 'F2', ITALIC = 'F3';

// Advance widths (per 1000 units) of characters 32 to 126. Oblique shares the regular widths.
const WIDTHS = {
  regular: [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
    667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611,
    278, 278, 278, 469, 556, 333,
    556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500,
    334, 260, 334, 584],
  bold: [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975,
    722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611,
    333, 278, 333, 584, 556, 333,
    556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500,
    389, 280, 389, 584]
};
// Punctuation above 127 in Windows-1252: [regular, bold]
const EXTRA_WIDTHS = {
  0x80: [556, 556], 0x85: [1000, 1000], 0x91: [222, 278], 0x92: [222, 278], 0x93: [333, 500], 0x94: [333, 500],
  0x95: [350, 350], 0x96: [556, 556], 0x97: [1000, 1000], 0x99: [1000, 1000]
};
const CP1252 = {
  '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94,
  '•': 0x95, '–': 0x96, '—': 0x97, '™': 0x99, 'Š': 0x8a, 'š': 0x9a, 'Œ': 0x8c, 'œ': 0x9c, 'Ž': 0x8e, 'ž': 0x9e, 'Ÿ': 0x9f
};
const BULLET = 0x95;

/** Text as Windows-1252 character codes; anything the fonts can't show is reduced to plain letters or dropped. */
function encode(text) {
  const out = [];
  const s = String(text == null ? '' : text)
    .replace(/[‐‑−]/g, '-').replace(/→/g, '->').replace(/[●▪‣⁃]/g, '•')
    .replace(/[​-‍﻿]/g, '');
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c === 0xa0 || c === 9 || c === 10 || c === 13) out.push(32);
    else if ((c >= 32 && c < 127) || (c > 0xa0 && c <= 0xff)) out.push(c);
    else if (CP1252[ch]) out.push(CP1252[ch]);
    else for (const b of ch.normalize('NFKD')) { const k = b.codePointAt(0); if (k >= 32 && k < 127) out.push(k); }
  }
  return out;
}

function charWidth(c, bold) {
  const table = bold ? WIDTHS.bold : WIDTHS.regular;
  if (c >= 32 && c < 127) return table[c - 32];
  if (EXTRA_WIDTHS[c]) return EXTRA_WIDTHS[c][bold ? 1 : 0];
  // Accented letters are as wide as the letter underneath
  const base = String.fromCharCode(c).normalize('NFD').charCodeAt(0);
  return base >= 32 && base < 127 ? table[base - 32] : 556;
}

const widthOf = (codes, font, size) => codes.reduce((w, c) => w + charWidth(c, font === BOLD), 0) * size / 1000;
const hex = (codes) => codes.map((c) => c.toString(16).padStart(2, '0')).join('');
const n = (x) => String(Math.round(x * 100) / 100);

class Doc {
  constructor({ margin, top, bottom }) {
    this.margin = margin;
    this.top = top;
    this.bottom = bottom;
    this.pages = [[]];
    this.y = PAGE.h - top; // top of the next line
  }

  get width() { return PAGE.w - 2 * this.margin; }

  /** Starts a new page unless `height` more fits on this one. */
  need(height) {
    if (this.y - height >= this.bottom) return;
    this.pages.push([]);
    this.y = PAGE.h - this.top;
  }

  gap(height) { this.y -= height; }

  put(codes, x, y, font, size) {
    if (codes.length) this.pages[this.pages.length - 1].push(`BT /${font} ${n(size)} Tf ${n(x)} ${n(y)} Td <${hex(codes)}> Tj ET`);
  }

  rule() {
    this.pages[this.pages.length - 1].push(`0.6 w ${n(this.margin)} ${n(this.y)} m ${n(PAGE.w - this.margin)} ${n(this.y)} l S`);
  }

  /**
   * Wraps and draws runs of text ([{ text, font }]), one line per `leading`.
   * Spaces inside a run can break; a non-breaking space ( ) keeps two words together.
   */
  paragraph(runs, { size, leading, x = this.margin, width = this.width - (x - this.margin), align = 'left' }) {
    const space = 278 * size / 1000;
    const words = [];
    for (const run of runs) {
      for (const w of String(run.text || '').split(/[ \t\r\n]+/).filter(Boolean)) {
        const codes = encode(w);
        if (codes.length) words.push({ codes, font: run.font || REGULAR, w: widthOf(codes, run.font || REGULAR, size) });
      }
    }
    const lines = [];
    let line = [], lw = 0;
    for (const word of words) {
      if (line.length && lw + space + word.w > width) { lines.push({ line, lw }); line = []; lw = 0; }
      lw += (line.length ? space : 0) + word.w;
      line.push(word);
    }
    if (line.length) lines.push({ line, lw });
    for (const { line: ws, lw: w } of lines) {
      this.need(leading);
      this.y -= leading;
      let cx = align === 'center' ? x + (width - w) / 2 : align === 'right' ? x + width - w : x;
      // One string per stretch of the same font, spaces included, so copied text keeps its spaces
      for (let i = 0; i < ws.length;) {
        let j = i;
        const codes = [];
        while (j < ws.length && ws[j].font === ws[i].font) { if (j > i) codes.push(32); codes.push(...ws[j].codes); j++; }
        if (j < ws.length) codes.push(32);
        this.put(codes, cx, this.y, ws[i].font, size);
        cx += widthOf(codes, ws[i].font, size);
        i = j;
      }
    }
    return lines.length;
  }

  /** Bold text on the left, with `right` (dates) on the same line at the right margin. */
  headline(left, right, { size, leading }) {
    this.need(leading * 2);
    const codes = encode(right);
    const rw = widthOf(codes, REGULAR, size);
    this.put(codes, PAGE.w - this.margin - rw, this.y - leading, REGULAR, size);
    this.paragraph([{ text: left, font: BOLD }], { size, leading, width: this.width - (rw ? rw + 12 : 0) });
  }

  toBuffer({ title = '', author = '' } = {}) {
    const objs = [null, null];
    const add = (s) => objs.push(s);
    const fonts = ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique']
      .map((f) => add(`<< /Type /Font /Subtype /Type1 /BaseFont /${f} /Encoding /WinAnsiEncoding >>`));
    const kids = this.pages.map((ops) => {
      const stream = ops.join('\n');
      const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
      return add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.w} ${PAGE.h}] /Contents ${content} 0 R `
        + `/Resources << /Font << /F1 ${fonts[0]} 0 R /F2 ${fonts[1]} 0 R /F3 ${fonts[2]} 0 R >> >> >>`);
    });
    objs[0] = '<< /Type /Catalog /Pages 2 0 R >>';
    objs[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
    const info = add(`<< /Title <${hex(encode(title))}> /Author <${hex(encode(author))}> /Producer (ApplyLog) >>`);
    let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
    const offsets = objs.map((body, i) => {
      const at = out.length;
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
      return at;
    });
    const xref = out.length;
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
      + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')
      + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, 'latin1');
  }
}

/** Lays the document out smaller and smaller until it fits one page; past that, it runs onto a second. */
function fitOnePage(layout) {
  for (const scale of [1, 0.96, 0.92, 0.88, 0.85]) {
    const doc = layout(scale);
    if (doc.pages.length === 1) return doc;
  }
  return layout(0.92);
}

const text = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const list = (a) => (Array.isArray(a) ? a.map(text).filter(Boolean) : []);
// Keep "San Jose, CA" and "(555) 010-1234" on one line
const unbroken = (s) => s.replace(/ /g, ' ');

function resumePdf(resume) {
  const name = text(resume.name);
  const contact = list(resume.contact);
  const summary = text(resume.summary);
  const sections = (Array.isArray(resume.sections) ? resume.sections : []).filter((s) => s && text(s.heading));
  const doc = fitOnePage((s) => {
    const d = new Doc({ margin: 46, top: 36, bottom: 36 });
    const body = { size: 10 * s, leading: 12.8 * s };
    d.paragraph([{ text: name, font: BOLD }], { size: 19 * s, leading: 23 * s, align: 'center' });
    if (contact.length) d.paragraph([{ text: contact.map(unbroken).join(' | ') }], { size: 9.5 * s, leading: 13 * s, align: 'center' });
    if (summary) { d.gap(5 * s); d.paragraph([{ text: summary }], body); }
    for (const section of sections) {
      const items = (Array.isArray(section.items) ? section.items : []).filter((it) => it && (text(it.title) || text(it.org)));
      // A heading never sits alone at the foot of a page
      d.need(13 * s + 9 * s + body.leading * 3);
      d.gap(8 * s);
      d.paragraph([{ text: text(section.heading).toUpperCase(), font: BOLD }], { size: 10.5 * s, leading: 13 * s });
      d.gap(3 * s);
      d.rule();
      d.gap(2 * s);
      items.forEach((it, i) => {
        if (i) d.gap(4 * s);
        const title = text(it.title) || text(it.org);
        const under = [text(it.title) ? text(it.org) : '', text(it.location)].filter(Boolean).join(', ');
        d.headline(title, text(it.dates), body);
        if (under) d.paragraph([{ text: under, font: ITALIC }], body);
        for (const bullet of list(it.bullets)) {
          d.need(body.leading);
          d.put([BULLET], d.margin + 5, d.y - body.leading, REGULAR, body.size);
          d.paragraph([{ text: bullet.replace(/^[•\-–*]\s*/, '') }], { ...body, x: d.margin + 15 });
        }
      });
      if (items.length && list(section.lines).length) d.gap(3 * s);
      for (const line of list(section.lines)) {
        // "Languages: Python, C++" gets a bold label
        const m = line.match(/^([^:]{2,32}:)\s+(.+)$/);
        d.paragraph(m ? [{ text: m[1], font: BOLD }, { text: m[2] }] : [{ text: line }], body);
      }
    }
    return d;
  });
  return doc.toBuffer({ title: `${name} Resume`, author: name });
}

function coverPdf({ name, contact, date, company, title, paragraphs }) {
  const who = text(name);
  const paras = list(paragraphs);
  const doc = fitOnePage((s) => {
    const d = new Doc({ margin: 72, top: 68, bottom: 60 });
    const body = { size: 11 * s, leading: 15.4 * s };
    d.paragraph([{ text: who, font: BOLD }], { size: 16 * s, leading: 20 * s });
    if (list(contact).length) d.paragraph([{ text: list(contact).map(unbroken).join(' | ') }], { size: 10 * s, leading: 14 * s });
    d.gap(20 * s);
    if (text(date)) { d.paragraph([{ text: text(date) }], body); d.gap(11 * s); }
    if (text(company)) d.paragraph([{ text: text(company) }], body);
    if (text(title)) d.paragraph([{ text: `Re: ${text(title)}` }], body);
    if (text(company) || text(title)) d.gap(11 * s);
    d.paragraph([{ text: 'Dear Hiring Manager,' }], body);
    for (const p of paras) { d.gap(9 * s); d.paragraph([{ text: p }], body); }
    d.gap(16 * s);
    d.paragraph([{ text: 'Sincerely,' }], body);
    d.paragraph([{ text: who }], body);
    return d;
  });
  return doc.toBuffer({ title: `${who} Cover Letter`, author: who });
}

module.exports = { resumePdf, coverPdf };
