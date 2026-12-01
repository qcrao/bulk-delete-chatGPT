/**
 * ChatGPT Bulk Delete - Conversation Export
 *
 * Exports the selected conversations as Markdown, with their images, in one
 * download (a .zip; a single chat without images is saved as a plain .md).
 *
 * Data comes from the same requests ChatGPT's own page makes (checked
 * 2026-12-01):
 *   GET /backend-api/conversation/{id}               the whole conversation tree
 *   GET /backend-api/files/download/{file_id}?...    a short-lived download_url
 *   GET {download_url}  (/backend-api/estuary/...)   the image bytes, same origin
 *
 * Everything is built in this tab. Conversation text and images are never
 * sent anywhere else, logged or reported.
 */

(function() {
  'use strict';

  if (window.conversationExportLoaded) {
    return;
  }
  window.conversationExportLoaded = true;

  // ---------------------------------------------------------------------------
  // Zip (stored, no compression): Markdown is small and images are already
  // compressed, so deflate would cost time for little gain.
  // ---------------------------------------------------------------------------

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  function dosDateTime(date) {
    const year = Math.max(1980, date.getFullYear());
    return {
      time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
      date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
    };
  }

  // files: [{ name, data: Uint8Array, date?: Date }] → Blob
  function buildZip(files) {
    const encoder = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;

    for (const file of files) {
      const name = encoder.encode(file.name);
      const data = file.data;
      const crc = crc32(data);
      const { time, date } = dosDateTime(file.date || new Date());

      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);         // version needed
      local.setUint16(6, 0x0800, true);     // bit 11: names are UTF-8
      local.setUint16(8, 0, true);          // stored
      local.setUint16(10, time, true);
      local.setUint16(12, date, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, data.length, true);
      local.setUint16(26, name.length, true);
      local.setUint16(28, 0, true);
      parts.push(local.buffer, name, data);

      const entry = new DataView(new ArrayBuffer(46));
      entry.setUint32(0, 0x02014b50, true);
      entry.setUint16(4, 20, true);         // made by
      entry.setUint16(6, 20, true);
      entry.setUint16(8, 0x0800, true);
      entry.setUint16(10, 0, true);
      entry.setUint16(12, time, true);
      entry.setUint16(14, date, true);
      entry.setUint32(16, crc, true);
      entry.setUint32(20, data.length, true);
      entry.setUint32(24, data.length, true);
      entry.setUint16(28, name.length, true);
      entry.setUint32(42, offset, true);    // the rest stays 0
      central.push(entry.buffer, name);

      offset += 30 + name.length + data.length;
    }

    const centralSize = central.reduce((sum, part) => sum + part.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
  }

  // ---------------------------------------------------------------------------
  // File names
  // ---------------------------------------------------------------------------

  // Safe on Windows, macOS and Linux; keeps CJK, emoji and so on.
  function safeFileName(text, fallback = 'Untitled') {
    const cleaned = String(text || '')
      .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/, '');
    const name = cleaned || fallback;
    // Keep well under the 255-byte limit most file systems have.
    let out = '';
    let bytes = 0;
    for (const ch of name) {
      bytes += new TextEncoder().encode(ch).length;
      if (bytes > 120) break;
      out += ch;
    }
    return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(out) ? `_${out}` : out;
  }

  function uniqueName(base, ext, used) {
    let name = `${base}${ext}`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n})${ext}`;
    used.add(name.toLowerCase());
    return name;
  }

  function isoDate(seconds) {
    const date = new Date(Number(seconds) * 1000);
    return Number.isFinite(date.getTime()) ? date : null;
  }

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function localDate(date) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function localDateTime(date) {
    return `${localDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  // ---------------------------------------------------------------------------
  // Conversation JSON → Markdown
  // ---------------------------------------------------------------------------

  // file id from "sediment://file_…" or "file-service://file-…"
  function fileIdFromPointer(pointer) {
    const match = typeof pointer === 'string' && pointer.match(/^[a-z-]+:\/\/(file[-_][A-Za-z0-9_-]+)$/);
    return match ? match[1] : null;
  }

  // The visible branch: from current_node up through its parents.
  function activeBranch(conversation) {
    const mapping = conversation.mapping || {};
    let id = conversation.current_node;
    if (!id || !mapping[id]) {
      // No current node: take the newest leaf.
      const leaves = Object.values(mapping).filter((node) => !node.children || node.children.length === 0);
      leaves.sort((a, b) => (a.message?.create_time || 0) - (b.message?.create_time || 0));
      id = leaves.length ? leaves[leaves.length - 1].id : null;
    }
    const chain = [];
    const seen = new Set();
    while (id && mapping[id] && !seen.has(id)) {
      seen.add(id);
      chain.push(mapping[id]);
      id = mapping[id].parent;
    }
    return chain.reverse().map((node) => node.message).filter(Boolean);
  }

  // Citation markers ChatGPT puts in the text. The answers carry their own
  // links, so the markers are dropped (or replaced with the link ChatGPT
  // shows in their place).
  function cleanAssistantText(text, metadata) {
    let out = String(text || '');
    const refs = Array.isArray(metadata?.content_references) ? metadata.content_references : [];
    // Only citation markers: other references (code-block widgets and the
    // like) point at real content that must stay. A citation either uses
    // the private-use marker characters or comes with the link text (`alt`)
    // ChatGPT shows in its place. Longest first so a marker inside another
    // doesn't break it.
    const withText = refs
      .filter((ref) => typeof ref?.matched_text === 'string' && ref.matched_text.length > 0)
      .filter((ref) => /[\ue200-\ue206]/.test(ref.matched_text) || typeof ref.alt === 'string')
      .sort((a, b) => b.matched_text.length - a.matched_text.length);
    for (const ref of withText) {
      // Image search results shown inline (older answers): link the pictures.
      const pictures = (Array.isArray(ref.images) ? ref.images : [])
        .map((image) => ({ url: [image?.content_url, image?.thumbnail_url].find(isWebImageUrl), title: image?.title }))
        .filter((image) => image.url);
      const replacement = pictures.length
        ? `\n\n${pictures.map((image) => `![${escapeAlt(image.title)}](${image.url})`).join('\n\n')}\n\n`
        : typeof ref.alt === 'string' ? ref.alt : '';
      out = out.split(ref.matched_text).join(replacement);
    }
    return out
      .replace(/<Cite\b[^>]*\/>/g, '')
      .replace(/<Cite\b[^>]*>[\s\S]*?<\/Cite>/g, '')
      .replace(/\ue200[^\ue201]*\ue201/g, '')
      .replace(/[\ue200-\ue206]/g, '')
      .replace(/[ \t]+([.,;:!?。，；：！？)])/g, '$1')
      .replace(/[ \t]+$/gm, '')
      .trim();
  }

  function fence(text, language = '') {
    const longest = Math.max(2, ...[...String(text).matchAll(/`+/g)].map((m) => m[0].length));
    const ticks = '`'.repeat(longest + 1);
    return `${ticks}${language}\n${String(text).replace(/\n$/, '')}\n${ticks}`;
  }

  function imageRef(id, images) {
    images.add(id);
    return `{{BDC_IMAGE:${id}}}`;
  }

  // ---------------------------------------------------------------------------
  // ChatGPT's visual answers ("generative UI", seen 2026-12): the text holds
  // JSX-like markup such as <box>, <grid>, <AsyncImage query="…"/> and
  // <caption>. ChatGPT stores its own Markdown version of the same answer in
  // metadata.model_dil_v2.fallbackMarkdown, with each picture written as
  //   image_group{"query":["…"],…}
  // and the image search results in appData.opGenui.componentResults.
  // Those pictures live on images.openai.com, which doesn't allow reading
  // them from chatgpt.com, so the Markdown links to them instead of
  // bundling them.
  // ---------------------------------------------------------------------------

  function escapeAlt(text) {
    return String(text || '').replace(/[\[\]\\]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function isWebImageUrl(url) {
    return typeof url === 'string' && /^https:\/\/[^\s()<>]+$/.test(url);
  }

  // query → [{ url, title }] from the visual answer's resolved images.
  function genUiImages(metadata) {
    const byQuery = new Map();
    const results = metadata?.model_dil_v2?.appData?.opGenui?.componentResults;
    if (!results || typeof results !== 'object') return byQuery;
    for (const result of Object.values(results)) {
      for (const image of result?.state?.images || []) {
        const url = [image?.content_url, image?.thumbnail_url, image?.original_content_url].find(isWebImageUrl);
        const query = image?.image_search_query;
        if (!url || typeof query !== 'string') continue;
        if (!byQuery.has(query)) byQuery.set(query, []);
        byQuery.get(query).push({ url, title: image.title || query });
      }
    }
    return byQuery;
  }

  function webImagesMarkdown(queries, byQuery, perQuery, t) {
    const lines = [];
    for (const query of queries) {
      const found = (byQuery.get(query) || []).slice(0, perQuery > 0 ? perQuery : undefined);
      if (found.length) {
        for (const image of found) lines.push(`![${escapeAlt(image.title)}](${image.url})`);
      } else {
        lines.push(`*${t('export.md.webImage', { query: escapeAlt(query) })}*`);
      }
    }
    return lines.join('\n\n');
  }

  // fallbackMarkdown with every image_group{…} written as images.
  function renderFallbackMarkdown(markdown, metadata, t) {
    const byQuery = genUiImages(metadata);
    // Written as \ue200image_group\ue202{…}\ue201 (private-use markers), or
    // as a bare line.
    const pattern = /\ue200image_group\ue202(\{[\s\S]*?\})\ue201|^[ \t]*image_group(\{.*\})[ \t]*$/gm;
    return markdown.replace(pattern, (match, marked, bare) => {
      const json = marked || bare;
      try {
        const spec = JSON.parse(json);
        const queries = (Array.isArray(spec.query) ? spec.query : [spec.query]).filter((q) => typeof q === 'string');
        return webImagesMarkdown(queries, byQuery, Number(spec.num_per_query) || 0, t);
      } catch (error) {
        return '';
      }
    });
  }

  function decodeAttr(value) {
    return value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  }

  // Last resort for a visual answer without fallbackMarkdown: drop the layout
  // tags and keep what they hold. Code blocks are left alone.
  // ---------------------------------------------------------------------------
  // Loops in visual answers: {#each [{lang:"Spanish",…}, …] as f} … {f.lang}
  // … {/each}. ChatGPT's own Markdown version leaves them out, so lists and
  // score bars went missing. The data is written inline; it is read as data
  // (never run) and the body repeated once per item.
  // ---------------------------------------------------------------------------

  // A JavaScript array/object literal as written by the model, read as JSON:
  // unquoted keys and single-quoted strings are allowed. null if unreadable.
  function parseLiteral(source) {
    let out = '';
    let i = 0;
    const src = String(source).trim();
    while (i < src.length) {
      const ch = src[i];
      if (ch === '"' || ch === "'") {
        let j = i + 1;
        let value = '';
        while (j < src.length && src[j] !== ch) {
          if (src[j] === '\\') { value += src[j] + src[j + 1]; j += 2; continue; }
          value += src[j++];
        }
        if (j >= src.length) return null;
        out += ch === '"' ? `"${value}"` : JSON.stringify(value.replace(/\\'/g, "'"));
        i = j + 1;
      } else if (/[A-Za-z_$]/.test(ch)) {
        const word = src.slice(i).match(/^[A-Za-z_$][\w$]*/)[0];
        const after = src.slice(i + word.length).match(/^\s*:/);
        if (after) out += JSON.stringify(word);
        else if (['true', 'false', 'null'].includes(word)) out += word;
        else return null; // a variable or call: not plain data
        i += word.length;
      } else {
        out += ch;
        i++;
      }
    }
    try {
      return JSON.parse(out.replace(/,(\s*[\]}])/g, '$1'));
    } catch (error) {
      return null;
    }
  }

  // "item.score", "item.score*10", "i+1" against the loop variables.
  function evalSimple(expression, scope) {
    const match = String(expression).trim().match(/^([A-Za-z_$][\w$]*)((?:\.[\w$]+|\[\d+\])*)(?:\s*([*/+-])\s*(-?\d+(?:\.\d+)?))?$/);
    if (!match || !Object.prototype.hasOwnProperty.call(scope, match[1])) return undefined;
    let value = scope[match[1]];
    for (const part of match[2].match(/\.[\w$]+|\[\d+\]/g) || []) {
      if (value == null) return undefined;
      value = value[part.startsWith('.') ? part.slice(1) : Number(part.slice(1, -1))];
    }
    if (match[3]) {
      const a = Number(value);
      const b = Number(match[4]);
      if (!Number.isFinite(a)) return undefined;
      value = match[3] === '*' ? a * b : match[3] === '/' ? a / b : match[3] === '+' ? a + b : a - b;
      value = Math.round(value * 1000) / 1000;
    }
    return value;
  }

  function substitute(text, scope) {
    if (!Object.keys(scope).length) return text;
    return text
      // attr={`${item.score*10}%`}
      .replace(/=\{\s*`([^`]*)`\s*\}/g, (m, tpl) => {
        let ok = true;
        const value = tpl.replace(/\$\{([^}]*)\}/g, (mm, expr) => {
          const v = evalSimple(expr, scope);
          if (v === undefined) ok = false;
          return v ?? '';
        });
        return ok ? `="${String(value).replace(/"/g, '&quot;')}"` : m;
      })
      // attr={item.color}
      .replace(/=\{([^{}]*)\}/g, (m, expr) => {
        const v = evalSimple(expr, scope);
        return v === undefined || typeof v === 'object' ? m : `="${String(v).replace(/"/g, '&quot;')}"`;
      })
      // {item.name} in text
      .replace(/\{([^{}#/:][^{}]*)\}/g, (m, expr) => {
        const v = evalSimple(expr, scope);
        return v === undefined || typeof v === 'object' ? m : String(v);
      });
  }

  function expandLoops(text, scope = {}, depth = 0) {
    const open = /\{#each\s+([\s\S]+?)\s+as\s+([A-Za-z_$][\w$]*)(?:\s*,\s*([A-Za-z_$][\w$]*))?\s*\}/g;
    let out = '';
    let pos = 0;
    let match;
    while ((match = open.exec(text))) {
      // The matching {/each}, counting nested loops.
      const tags = /\{#each\b|\{\/each\}/g;
      tags.lastIndex = open.lastIndex;
      let level = 1;
      let end = -1;
      let tag;
      while ((tag = tags.exec(text))) {
        level += tag[0] === '{/each}' ? -1 : 1;
        if (level === 0) { end = tag.index; break; }
      }
      if (end < 0) break;
      out += substitute(text.slice(pos, match.index), scope);
      const body = text.slice(open.lastIndex, end);
      const source = match[1].trim();
      const items = source.startsWith('[') ? parseLiteral(source) : evalSimple(source, scope);
      if (Array.isArray(items) && depth < 4) {
        items.slice(0, 500).forEach((item, index) => {
          const inner = { ...scope, [match[2]]: item };
          if (match[3]) inner[match[3]] = index;
          out += expandLoops(body, inner, depth + 1);
        });
      }
      pos = end + '{/each}'.length;
      open.lastIndex = pos;
    }
    return out + substitute(text.slice(pos), scope);
  }

  // attr={…} values still left after the loops are expanded (conditions such
  // as {score>=90?"#278B69":"#8CA69D"}) are dropped whole: a ">" inside one
  // would otherwise end the tag early and leak the rest into the text.
  function dropExpressionAttrs(text) {
    let out = '';
    let i = 0;
    while (i < text.length) {
      const at = text.indexOf('={', i);
      if (at < 0) break;
      let depth = 0;
      let j = at + 1;
      let quote = null;
      for (; j < text.length; j++) {
        const ch = text[j];
        if (quote) {
          if (ch === '\\') j++;
          else if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'" || ch === '`') quote = ch;
        else if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) break;
      }
      if (j >= text.length) break; // unbalanced: leave the rest as it is
      out += `${text.slice(i, at)}=""`;
      i = j + 1;
    }
    return out + text.slice(i);
  }

  // Width "86%" → "████████▌░ 86%": the score bars of a visual answer.
  function textBar(percent) {
    const p = Math.max(0, Math.min(100, Number(percent)));
    const cells = p / 10;
    const full = Math.floor(cells);
    const half = cells - full >= 0.5 ? 1 : 0;
    return `${'\u2588'.repeat(full)}${half ? '\u258c' : ''}${'\u2591'.repeat(10 - full - half)} ${Math.round(p)}%`;
  }

  const ANY_TAG = /<\/?(?:[a-z][a-z0-9]*(?:-[a-z0-9]+)*|[A-Z][A-Za-z0-9]*)\b(?:\s+[a-zA-Z_:][\w:.-]*(?:=(?:"[^"]*"|'[^']*'|\{[^}]*\}|[^\s"'<>\/=]+))?)*\s*\/?>/g;

  function stripGenUiMarkup(text, metadata, t) {
    const byQuery = genUiImages(metadata);
    const chunks = dropExpressionAttrs(expandLoops(String(text))).split(/(^```[\s\S]*?^```[ \t]*$|`[^`\n]+`)/m);
    return chunks.map((chunk, index) => {
      if (index % 2 === 1) return chunk;
      return chunk
        .replace(/<AsyncImage\b([^>]*?)\/?>/g, (tag, attrs) => {
          const query = attrs.match(/\bquery=(?:"([^"]*)"|'([^']*)')/);
          return query ? `\n${webImagesMarkdown([decodeAttr(query[1] ?? query[2])], byQuery, 0, t)}\n` : '';
        })
        .replace(/<caption\b[^>]*>([\s\S]*?)<\/caption>/g, (tag, inner) => (inner.trim() ? `*${inner.trim()}*` : ''))
        .replace(/<badge\b[^>]*>([\s\S]*?)<\/badge>/g, (tag, inner) => (inner.trim() ? `(${inner.trim()})` : ''))
        .replace(/<icon\b[^>]*\bname="(?:check|circle-check|check-circle)[\w-]*"[^>]*\/?>/g, '\u2713')
        .replace(/<icon\b[^>]*\/?>/g, '')
        // A filled bar: a self-closing shape with a percentage width.
        .replace(/<[a-z]+\b[^>]*\swidth="(\d+(?:\.\d+)?)%"[^>]*\/>/g, (tag, width) => `\n${textBar(width)}\n`)
        .replace(/<spacer\b[^>]*\/?>/g, '\u00a0\u00b7\u00a0')
        // A row reads as one line: innermost rows first.
        .replace(/<row\b[^>]*>((?:(?!<row\b)[\s\S])*?)<\/row>/g, (tag, inner) => {
          const line = inner.replace(ANY_TAG, '\n').split('\n').map((part) => part.trim()).filter(Boolean).join(' ')
            .replace(/(?:\s*\u00a0\u00b7\u00a0\s*)+/g, ' \u00b7 ').replace(/^ \u00b7 | \u00b7 $/g, '').trim();
          return line ? `\n\n${line}\n\n` : '\n';
        })
        .replace(/\u00a0\u00b7\u00a0/g, '')
        // Boxes and cards end a paragraph.
        .replace(/<\/?(?:box|card|stack|column|grid)\b[^>]*>/g, '\n\n')
        // Any other tag of the visual vocabulary: lowercase-with-dashes or
        // PascalCase names, alone or around text.
        .replace(ANY_TAG, '')
        // Leftover control markers of the visual language.
        .replace(/\{[#:/](?:if|else|each)\b[^{}]*\}/g, '')
        .split('\n')
        .map((line) => line.trim())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n');
    }).join('').trim();
  }

  // ---------------------------------------------------------------------------
  // SVG drawings. ChatGPT draws them in the page; exported, they would only
  // be code. Each one is saved as images/<conversation>-<n>.svg and shown as
  // an image, which Markdown viewers display (Typora, VS Code, Obsidian,
  // GitHub). Visual answers write them in React style (strokeWidth="2",
  // fontSize={14}), which an .svg file doesn't understand, so the attributes
  // are converted to SVG's own names.
  // ---------------------------------------------------------------------------

  // SVG attributes that really are camelCase; everything else camelCase is
  // React spelling of a dashed name (strokeWidth → stroke-width).
  const SVG_CAMEL_ATTRS = new Set(('viewBox preserveAspectRatio gradientUnits gradientTransform patternUnits ' +
    'patternContentUnits patternTransform clipPathUnits maskUnits maskContentUnits markerWidth markerHeight ' +
    'markerUnits refX refY textLength lengthAdjust spreadMethod stdDeviation baseFrequency numOctaves ' +
    'kernelMatrix kernelUnitLength tableValues pathLength startOffset filterUnits primitiveUnits attributeName ' +
    'attributeType repeatCount repeatDur keyTimes keySplines keyPoints calcMode xChannelSelector yChannelSelector ' +
    'diffuseConstant specularConstant specularExponent surfaceScale limitingConeAngle pointsAtX pointsAtY ' +
    'pointsAtZ edgeMode targetX targetY preserveAlpha requiredFeatures requiredExtensions systemLanguage ' +
    'zoomAndPan contentScriptType contentStyleType baseProfile').split(' '));

  let svgSink = null; // { prefix, files: [{ name, text }] } while one conversation is converted

  function toSvgFile(svg) {
    let out = String(svg)
      // React expression values: {2} → "2", {"a"} → "a"; style objects dropped.
      .replace(/\s(style)=\{\{[^}]*\}\}/g, '')
      .replace(/=\{\s*(?:"([^"]*)"|'([^']*)'|([^{}"']*?))\s*\}/g, (m, a, b, c) => `="${(a ?? b ?? c ?? '').replace(/"/g, '&quot;')}"`)
      .replace(/(<[a-zA-Z][^<>]*?>)/g, (tag) => tag.replace(/\s([a-z]+[A-Z][A-Za-z]*)(?==)/g, (m, name) => {
        if (SVG_CAMEL_ATTRS.has(name)) return m;
        if (name === 'className') return ' class';
        if (name === 'xlinkHref') return ' xlink:href';
        return ` ${name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;
      }));
    const open = out.match(/<svg\b[^>]*>/);
    if (open) {
      let tag = open[0];
      if (!/\sxmlns=/.test(tag)) tag = tag.replace(/<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"');
      // ChatGPT draws text in its own font; a file would fall back to serif.
      if (!/\sfont-family=/.test(tag)) tag = tag.replace(/<svg\b/, '<svg font-family="system-ui, -apple-system, Segoe UI, Helvetica, Arial, sans-serif"');
      if (/xlink:/.test(out) && !/\sxmlns:xlink=/.test(tag)) tag = tag.replace(/<svg\b/, '<svg xmlns:xlink="http://www.w3.org/1999/xlink"');
      // As a file there is no container for width="100%": use the drawing's own size.
      const box = tag.match(/\sviewBox="\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*"/);
      if (box && /\swidth="\d+%"/.test(tag)) tag = tag.replace(/\swidth="\d+%"/, ` width="${box[1]}"`);
      if (box && /\sheight="\d+%"/.test(tag)) tag = tag.replace(/\sheight="\d+%"/, ` height="${box[2]}"`);
      out = out.replace(open[0], tag);
    }
    return `<?xml version="1.0" encoding="UTF-8"?>\n${out.trim()}\n`;
  }

  // Saves the drawing and returns its Markdown image line (or null when no
  // conversation is being converted, e.g. in a unit test of one message).
  function svgImage(svg) {
    if (!svgSink) return null;
    const name = `images/${svgSink.prefix}-${svgSink.files.length + 1}.svg`;
    svgSink.files.push({ name, text: toSvgFile(svg) });
    return `![](${name})`;
  }

  // ```svg blocks (and code blocks holding nothing but one <svg>): the image.
  // In an ordinary answer the code may be what the user asked for, so it is
  // kept below in a collapsed block; a visual answer only ever showed the
  // drawing.
  function renderSvgCodeBlocks(markdown, keepCode) {
    return markdown.replace(/^```[ \t]*(svg|xml|html)?[ \t]*\n(\s*<svg\b[\s\S]*?<\/svg>\s*)\n```[ \t]*$/gim, (block, lang, code) => {
      const image = svgImage(code.trim());
      if (!image) return block;
      return keepCode ? `${image}\n\n<details><summary>SVG</summary>\n\n${block}\n\n</details>` : image;
    });
  }

  // Bare <svg>…</svg> in a visual answer, outside code: the image only.
  function renderBareSvgs(text) {
    const chunks = String(text).split(/(^```[\s\S]*?^```[ \t]*$)/m);
    return chunks.map((chunk, index) => (index % 2 === 1 ? chunk
      : chunk.replace(/<svg\b[\s\S]*?<\/svg>/g, (svg) => {
        const image = svgImage(svg);
        return image ? `\n\n${image}\n\n` : svg;
      }))).join('');
  }

  // The text of an assistant message as Markdown.
  function assistantMarkdown(text, metadata, t) {
    const dil = metadata?.model_dil_v2;
    // ChatGPT's own Markdown version drops loops ({#each …}): read the original then.
    if (dil && typeof dil.fallbackMarkdown === 'string' && dil.fallbackMarkdown.trim() && !/\{#each\b/.test(text)) {
      const markdown = renderBareSvgs(renderFallbackMarkdown(dil.fallbackMarkdown, metadata, t));
      return cleanAssistantText(renderSvgCodeBlocks(markdown, false), metadata);
    }
    if (dil || /<AsyncImage\b/.test(text)) {
      // Drawings first: the layout-tag cleanup would take them apart.
      return cleanAssistantText(renderSvgCodeBlocks(stripGenUiMarkup(renderBareSvgs(text), metadata, t), false), metadata);
    }
    return cleanAssistantText(renderSvgCodeBlocks(text, true), metadata);
  }

  // Returns { side: 'user' | 'assistant', blocks: [string] } or null to skip.
  function renderMessage(message, images, t) {
    const role = message.author?.role;
    const content = message.content || {};
    const metadata = message.metadata || {};
    const type = content.content_type;

    if (role === 'system') return null;
    if (metadata.is_visually_hidden_from_conversation) return null;
    // Model-side context (memory, custom instructions) and reasoning.
    if (['user_editable_context', 'model_editable_context', 'thoughts', 'reasoning_recap',
      'tether_browsing_display', 'tether_quote', 'system_error'].includes(type)) {
      return null;
    }

    const side = role === 'user' ? 'user' : 'assistant';
    const blocks = [];

    if (role === 'tool') {
      // Only what the user saw: images (charts, generated pictures) and
      // printed output. Search results and other tool chatter are skipped.
      if (type === 'execution_output') {
        const shown = String(content.text || '').replace(/<<ImageDisplayed>>/g, '').trim();
        if (shown) blocks.push(fence(shown));
        for (const item of metadata.aggregate_result?.messages || []) {
          const id = fileIdFromPointer(item?.image_url);
          if (id) blocks.push(imageRef(id, images));
        }
      } else if (type === 'multimodal_text') {
        for (const part of content.parts || []) {
          const id = fileIdFromPointer(part?.asset_pointer);
          if (id) blocks.push(imageRef(id, images));
        }
      }
      return blocks.length ? { side, blocks } : null;
    }

    if (type === 'text' || type === 'multimodal_text') {
      const textParts = [];
      for (const part of content.parts || []) {
        if (typeof part === 'string') {
          textParts.push(part);
        } else if (part && typeof part === 'object') {
          const id = fileIdFromPointer(part.asset_pointer);
          if (id) {
            if (textParts.length) blocks.push(textParts.splice(0).join('\n'));
            blocks.push(imageRef(id, images));
          }
          // Audio and other non-image parts have no Markdown form.
        }
      }
      if (textParts.length) blocks.push(textParts.join('\n'));
      if (role !== 'user') {
        for (let i = 0; i < blocks.length; i++) {
          if (!blocks[i].startsWith('{{BDC_IMAGE:')) blocks[i] = assistantMarkdown(blocks[i], metadata, t);
        }
      }
      // Non-image attachments: names only.
      const attachments = (metadata.attachments || []).filter(
        (file) => file && file.name && !String(file.mime_type || '').startsWith('image/')
      );
      if (attachments.length) {
        blocks.push(attachments.map((file) => `- ${t('export.md.attachment', { name: file.name })}`).join('\n'));
      }
    } else if (type === 'code') {
      // Code ChatGPT ran (Python etc.). Free-form tool calls such as search
      // queries are not code the user wrote or saw as such.
      const recipient = message.recipient || '';
      if (recipient === 'python' || recipient === 'all' || /^container\./.test(recipient)) {
        const language = content.language && content.language !== 'unknown' ? content.language : (recipient === 'python' ? 'python' : '');
        if (String(content.text || '').trim()) blocks.push(fence(content.text, language));
      }
    } else if (typeof content.text === 'string' && content.text.trim()) {
      // Unknown type with plain text: keep the text rather than lose it.
      blocks.push(cleanAssistantText(content.text, metadata));
    } else if (role === 'assistant' && type) {
      blocks.push(`> ${t('export.md.unsupported', { type })}`);
    }

    const visible = blocks.filter((block) => block && block.trim());
    return visible.length ? { side, blocks: visible } : null;
  }

  // → { markdown (with image placeholders), images: Set<fileId> }
  function conversationToMarkdown(conversation, conversationId, t) {
    svgSink = { prefix: String(conversationId), files: [] };
    try {
      return { ...conversationToMarkdownInner(conversation, conversationId, t), svgs: svgSink.files };
    } finally {
      svgSink = null;
    }
  }

  function conversationToMarkdownInner(conversation, conversationId, t) {
    const images = new Set();
    const lines = [];
    const title = conversation.title || t('export.md.untitled');
    lines.push(`# ${title.replace(/\n/g, ' ')}`, '');

    const created = isoDate(conversation.create_time);
    const updated = isoDate(conversation.update_time);
    const meta = [];
    if (created) meta.push(`- ${t('export.md.created')}: ${localDateTime(created)}`);
    if (updated) meta.push(`- ${t('export.md.updated')}: ${localDateTime(updated)}`);
    meta.push(`- ${t('export.md.link')}: ${location.origin}/c/${conversationId}`);
    lines.push(...meta, '');

    let lastSide = null;
    for (const message of activeBranch(conversation)) {
      const rendered = renderMessage(message, images, t);
      if (!rendered) continue;
      if (rendered.side !== lastSide) {
        lines.push('---', '', `## ${rendered.side === 'user' ? t('export.md.you') : t('export.md.chatgpt')}`, '');
        lastSide = rendered.side;
      }
      for (const block of rendered.blocks) lines.push(block, '');
    }
    return { title, markdown: `${lines.join('\n').trim()}\n`, images };
  }

  // ---------------------------------------------------------------------------
  // Images
  // ---------------------------------------------------------------------------

  function sniffExtension(bytes, mime) {
    const b = bytes;
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif';
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
      && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
    const fromMime = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg' }[mime];
    return fromMime || 'bin';
  }

  // ---------------------------------------------------------------------------
  // Run
  // ---------------------------------------------------------------------------

  function randomGap(settings, multiplier) {
    let gap = settings.MIN_GAP_MS + Math.random() * settings.JITTER_MS;
    if (Math.random() < settings.LONG_PAUSE_CHANCE) {
      gap += settings.LONG_PAUSE_MIN_MS + Math.random() * (settings.LONG_PAUSE_MAX_MS - settings.LONG_PAUSE_MIN_MS);
    }
    return Math.round(gap * multiplier);
  }

  function triggerDownload(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.style.display = 'none';
    link.setAttribute('data-bulk-delete-ignore', 'true');
    (document.body || document.documentElement).appendChild(link);
    link.click();
    link.remove();
    // Long enough for the browser to start reading the blob.
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  /**
   * Exports conversations by id.
   *   routes:     the selected rows' routes ("/c/<id>" or "/g/<slug>/c/<id>")
   *   onProgress: ({ done, total, phase }) => void
   *   onItem:     (route, 'exporting' | 'exported' | null) => void, per conversation
   *   signal:     { cancelled } checked between requests
   * Resolves to { exported, failed: [{ route, reason }], images, imageFailures,
   *               stoppedBy, fileName }
   */
  async function exportConversations(routes, { onProgress = () => {}, onItem = () => {}, signal = {}, download = true } = {}) {
    const api = window.ChatGPTApi;
    const t = (key, params) => window.BDI18n.t(key, params);
    const settings = UI_CONFIG.EXPORT;
    const limits = UI_CONFIG.API_FALLBACK;

    const state = { stoppedBy: null, rateLimitHits: 0, multiplier: 1, gaps: [] };
    let lastAt = 0;

    // One backend GET with the run's pacing and 429/403 rules. A 403 stops
    // the run only for a conversation: one image link can be refused (old,
    // removed or blocked file) without ChatGPT refusing us.
    async function get(path, { stopOn403 = true, ...options } = {}) {
      while (true) {
        if (signal.cancelled) return { ok: false, status: 0, code: 'cancelled' };
        if (state.stoppedBy) return { ok: false, status: 0, code: state.stoppedBy };
        const gap = randomGap(settings, state.multiplier);
        const result = await api.get(path, { ...options, minGapMs: gap });
        const now = Date.now();
        if (lastAt) state.gaps.push(now - lastAt);
        lastAt = now;
        // Signed out: every request after this would fail the same way.
        if (result.code === 'session_error' || result.status === 401) {
          state.stoppedBy = 'signed_out';
          return result;
        }
        if (result.status === 403) {
          if (stopOn403) state.stoppedBy = 'forbidden';
          return result;
        }
        if (result.status !== 429) return result;
        state.rateLimitHits++;
        state.multiplier = Math.min(limits.RATE_LIMIT_MAX_GAP_MULTIPLIER, state.multiplier * 2);
        if (state.rateLimitHits >= limits.RATE_LIMIT_MAX_HITS_PER_RUN) {
          state.stoppedBy = 'rate_limit';
          return result;
        }
        const pauseMs = Math.min(
          limits.RATE_LIMIT_MAX_PAUSE_MS,
          Math.max(limits.RATE_LIMIT_MIN_PAUSE_MS, result.retryAfterMs ?? limits.RATE_LIMIT_DEFAULT_PAUSE_MS)
        );
        console.warn(`Export: ChatGPT is rate limiting (429); pausing ${Math.round(pauseMs / 1000)}s`);
        onProgress({ phase: 'paused', pauseMs });
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
      }
    }

    // Unique conversations, in the order they were selected.
    const ids = [];
    const failed = [];
    for (const route of routes) {
      const id = api.conversationIdFromRoute(route);
      if (!id) failed.push({ route, reason: 'no_id' });
      else if (!ids.some((entry) => entry.id === id)) ids.push({ id, route });
    }

    const docs = [];            // { title, markdown, images, created, id }
    const imageFiles = new Map(); // fileId → { name, data } | null (failed)
    const usedNames = new Set();
    let imageFailures = 0;
    const total = ids.length;

    for (let i = 0; i < ids.length; i++) {
      const { id, route } = ids[i];
      onProgress({ phase: 'conversation', done: i, total });
      onItem(route, 'exporting');
      const response = await get(`/backend-api/conversation/${id}`);
      if (!response.ok) {
        onItem(route, null);
        failed.push({ route, reason: response.code || `http_${response.status}` });
        if (signal.cancelled || state.stoppedBy) {
          // Count the rest as not exported.
          for (const rest of ids.slice(i + 1)) failed.push({ route: rest.route, reason: signal.cancelled ? 'cancelled' : state.stoppedBy });
          break;
        }
        continue;
      }
      let doc;
      try {
        doc = conversationToMarkdown(response.json, id, t);
      } catch (error) {
        console.warn('Export: could not read a conversation', error);
        onItem(route, null);
        failed.push({ route, reason: 'parse_error' });
        continue;
      }
      doc.id = id;
      doc.created = isoDate(response.json.create_time);

      for (const fileId of doc.images) {
        if (imageFiles.has(fileId)) continue;
        const link = await get(
          `/backend-api/files/download/${encodeURIComponent(fileId)}?conversation_id=${id}&download_intent=false&inline=true`,
          { stopOn403: false }
        );
        const url = link.ok && typeof link.json?.download_url === 'string' ? link.json.download_url : null;
        const bytes = url ? await get(url, { as: 'blob', timeoutMs: settings.IMAGE_TIMEOUT_MS, stopOn403: false }) : null;
        if (bytes?.ok && bytes.blob) {
          const data = new Uint8Array(await bytes.blob.arrayBuffer());
          const ext = sniffExtension(data, bytes.blob.type);
          imageFiles.set(fileId, { name: `images/${fileId}.${ext}`, data });
        } else {
          imageFiles.set(fileId, null);
          imageFailures++;
        }
        if (signal.cancelled || state.stoppedBy) {
          // The images never tried are missing too.
          for (const rest of doc.images) {
            if (!imageFiles.has(rest)) {
              imageFiles.set(rest, null);
              imageFailures++;
            }
          }
          break;
        }
      }
      doc.route = route;
      docs.push(doc);
      onItem(route, 'exported');
    }
    onProgress({ phase: 'packing', done: total, total });

    // Fill in the image links now that names are known.
    const encoder = new TextEncoder();
    const files = [];
    for (const doc of docs) {
      const prefix = doc.created ? `${localDate(doc.created)} ` : '';
      const name = uniqueName(`${prefix}${safeFileName(doc.title)}`, '.md', usedNames);
      // ChatGPT can list one picture twice (e.g. an image generation result
      // and its echo); show it once.
      const shown = new Set();
      const markdown = doc.markdown.replace(/\{\{BDC_IMAGE:([^}]+)\}\}\n*/g, (match, fileId) => {
        if (shown.has(fileId)) return '';
        shown.add(fileId);
        const trailing = match.slice(match.indexOf('}}') + 2);
        const file = imageFiles.get(fileId);
        if (file) return `![](${file.name})${trailing}`;
        return `*${t('export.md.imageMissing')}*${trailing}`;
      });
      files.push({ name, data: encoder.encode(markdown), date: doc.created || undefined });
    }
    const usedImages = [...imageFiles.values()].filter(Boolean);
    for (const image of usedImages) files.push({ name: image.name, data: image.data });
    for (const doc of docs) {
      for (const svg of doc.svgs || []) usedImages.push(files[files.push({ name: svg.name, data: encoder.encode(svg.text) }) - 1]);
    }

    let fileName = null;
    // A run the server refused partway (daily limit, signed out of the
    // extension) gives no file.
    if (files.length && download && !signal.cancelled) {
      const stamp = localDate(new Date());
      if (docs.length === 1 && usedImages.length === 0) {
        fileName = files[0].name;
        triggerDownload(new Blob([files[0].data], { type: 'text/markdown;charset=utf-8' }), fileName);
      } else {
        fileName = `ChatGPT export ${stamp}.zip`;
        triggerDownload(buildZip(files), fileName);
      }
    }

    return {
      exported: docs.length,
      exportedRoutes: docs.map((doc) => doc.route),
      failed,
      images: usedImages.length,
      imageFailures,
      stoppedBy: signal.cancelled ? 'cancelled' : state.stoppedBy,
      fileName,
      gaps: state.gaps,
      // For tests: the files that went into the download.
      files: download ? undefined : files
    };
  }

  // ---------------------------------------------------------------------------
  // "Exported" mark on sidebar rows, until the page reloads. Rows can be
  // re-rendered by ChatGPT; checkboxManager calls decorateRow() whenever it
  // (re)adds a row's checkbox, so the mark comes back with it.
  // ---------------------------------------------------------------------------

  const BADGE_CLASS = 'bulk-delete-exported-badge';
  const BADGE_STYLE_ID = 'bulk-delete-exported-style';
  const EXPORTED_CHECKBOX_CLASS = 'bulk-delete-exported';
  // route → 'exporting' | 'exported'
  const rowStates = new Map();

  function injectBadgeStyles() {
    if (document.getElementById(BADGE_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = BADGE_STYLE_ID;
    style.textContent = `
      .${BADGE_CLASS} {
        position: absolute !important;
        inset-inline-end: 8px !important;
        top: 50% !important;
        transform: translateY(-50%) !important;
        z-index: 9 !important;
        display: inline-flex !important;
        align-items: center !important;
        gap: 3px !important;
        padding: 0 7px !important;
        border-radius: 999px !important;
        /* Tint over the sidebar's own colour, so the title doesn't show
           through; the shadow fades the title out before the tag. */
        background: linear-gradient(rgba(16, 163, 127, 0.14), rgba(16, 163, 127, 0.14)),
          var(--bdc-row-bg, #f9f9f9) !important;
        box-shadow: -14px 0 8px -4px var(--bdc-row-bg, #f9f9f9) !important;
        color: #0f8f6f !important;
        font-size: 11px !important;
        font-weight: 600 !important;
        line-height: 18px !important;
        white-space: nowrap !important;
        pointer-events: none !important;
        transition: opacity 0.15s ease;
      }
      .${BADGE_CLASS}[data-state="exporting"] {
        background: linear-gradient(rgba(127, 127, 127, 0.14), rgba(127, 127, 127, 0.14)),
          var(--bdc-row-bg, #f9f9f9) !important;
        color: inherit !important;
        font-weight: 500 !important;
        animation: bdc-export-pulse 1.2s ease-in-out infinite;
      }
      @keyframes bdc-export-pulse { 50% { opacity: 0.45; } }
      .dark .${BADGE_CLASS}, [data-theme="dark"] .${BADGE_CLASS} { color: #3ccf9f !important; }
      [dir="rtl"] .${BADGE_CLASS} { box-shadow: 14px 0 8px -4px var(--bdc-row-bg, #f9f9f9) !important; }
      li:hover .${BADGE_CLASS}, [data-bulk-delete-conversation-owner="true"]:hover .${BADGE_CLASS} { opacity: 0; }
      .${EXPORTED_CHECKBOX_CLASS} { accent-color: #10a37f !important; }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // First opaque background colour at or above the row (light or dark theme).
  function backgroundBehind(element) {
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      const color = getComputedStyle(node).backgroundColor;
      const alpha = color.match(/rgba\([^)]*,\s*([\d.]+)\)/);
      if (color && color !== 'transparent' && !(alpha && Number(alpha[1]) < 1)) return color;
    }
    return getComputedStyle(document.body).backgroundColor || '#f9f9f9';
  }

  function decorateRow(conversation, route) {
    if (!conversation || !route) return;
    const rowState = rowStates.get(route);
    conversation.querySelectorAll(`.${BADGE_CLASS}`).forEach((badge) => badge.remove());
    if (!rowState) return;
    injectBadgeStyles();
    const badge = document.createElement('span');
    badge.className = BADGE_CLASS;
    badge.dataset.state = rowState;
    if (rowState === 'exporting') {
      badge.textContent = window.BDI18n.t('progress.exporting');
      badge.setAttribute('aria-hidden', 'true');
      badge.style.setProperty('--bdc-row-bg', backgroundBehind(conversation));
      conversation.appendChild(badge);
      return;
    }
    badge.textContent = `\u2713 ${window.BDI18n.t('export.badge')}`;
    badge.setAttribute('aria-hidden', 'true');
    badge.style.setProperty('--bdc-row-bg', backgroundBehind(conversation));
    // Append only: reordering React's children crashes the sidebar.
    conversation.appendChild(badge);
    conversation.querySelectorAll('.conversation-checkbox').forEach((checkbox) => {
      if (checkbox.dataset.bulkDeleteRoute === route) {
        checkbox.classList.add(EXPORTED_CHECKBOX_CLASS);
        checkbox.title = window.BDI18n.t('export.badge.title');
      }
    });
  }

  // Updates every row of a conversation (it can be listed twice: project
  // folder + Recents). state null clears the mark.
  function setRowState(route, rowState) {
    if (!route) return;
    if (rowState) rowStates.set(route, rowState);
    else rowStates.delete(route);
    document.querySelectorAll('.conversation-checkbox').forEach((checkbox) => {
      if (checkbox.dataset.bulkDeleteRoute === route && checkbox.parentElement) {
        decorateRow(checkbox.parentElement, route);
      }
    });
  }

  function clearBadges() {
    document.querySelectorAll(`.${BADGE_CLASS}`).forEach((badge) => badge.remove());
  }

  // ---------------------------------------------------------------------------
  // "Saved" message on the page after an export. A web page can't learn the
  // download folder, so it names the file and opens the browser's download
  // list (which shows the file and can open its folder).
  // ---------------------------------------------------------------------------

  const TOAST_ID = 'bulk-delete-export-toast';
  const TOAST_MS = 20000;

  function showSavedToast({ count, fileName }) {
    const t = (key, params) => window.BDI18n.t(key, params);
    document.getElementById(TOAST_ID)?.remove();
    if (!document.getElementById(`${TOAST_ID}-style`)) {
      const style = document.createElement('style');
      style.id = `${TOAST_ID}-style`;
      style.textContent = `
        #${TOAST_ID} {
          position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%);
          z-index: 2147482500; max-width: min(460px, calc(100vw - 32px));
          display: flex; align-items: flex-start; gap: 12px;
          padding-block: 12px; padding-inline: 16px 12px; border-radius: 14px;
          background: #0d0d0d; color: #fff; font-size: 13px; line-height: 1.45;
          box-shadow: 0 10px 32px rgba(0, 0, 0, 0.28);
          animation: bdc-toast-in 0.2s ease-out;
        }
        @keyframes bdc-toast-in { from { opacity: 0; transform: translate(-50%, 8px); } }
        #${TOAST_ID} .bdc-toast-icon {
          flex: none; width: 22px; height: 22px; border-radius: 50%;
          display: flex; align-items: center; justify-content: center;
          background: #10a37f; color: #fff; font-size: 13px; font-weight: 700; margin-top: 1px;
        }
        #${TOAST_ID} .bdc-toast-body { flex: 1; min-width: 0; }
        #${TOAST_ID} .bdc-toast-title { font-weight: 600; }
        #${TOAST_ID} .bdc-toast-file { opacity: 0.75; overflow-wrap: anywhere; }
        #${TOAST_ID} .bdc-toast-actions { display: flex; gap: 8px; margin-top: 8px; }
        #${TOAST_ID} button {
          border: 0; border-radius: 8px; padding: 6px 10px; font: inherit; font-weight: 600; cursor: pointer;
        }
        #${TOAST_ID} .bdc-toast-open { background: #fff; color: #0d0d0d; }
        #${TOAST_ID} .bdc-toast-close {
          flex: none; background: transparent; color: #fff; opacity: 0.6; padding: 2px 6px; font-size: 16px; line-height: 1;
        }
        #${TOAST_ID} .bdc-toast-close:hover { opacity: 1; }
      `;
      (document.head || document.documentElement).appendChild(style);
    }

    const toast = document.createElement('div');
    toast.id = TOAST_ID;
    toast.setAttribute('role', 'status');
    toast.setAttribute('data-bulk-delete-ignore', 'true');

    const icon = document.createElement('span');
    icon.className = 'bdc-toast-icon';
    icon.textContent = '\u2713';
    icon.setAttribute('aria-hidden', 'true');

    const body = document.createElement('div');
    body.className = 'bdc-toast-body';
    const title = document.createElement('div');
    title.className = 'bdc-toast-title';
    title.textContent = t('export.toast.title', { count });
    const file = document.createElement('div');
    file.className = 'bdc-toast-file';
    file.textContent = t('export.toast.saved', { file: fileName });
    const actions = document.createElement('div');
    actions.className = 'bdc-toast-actions';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'bdc-toast-open';
    open.textContent = t('export.toast.open');
    open.addEventListener('click', () => {
      try {
        chrome.runtime.sendMessage({ action: 'openDownloads' }, () => void chrome.runtime.lastError);
      } catch (error) {
        console.warn('Could not open the download list:', error);
      }
    });
    actions.appendChild(open);
    body.append(title, file, actions);

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'bdc-toast-close';
    close.textContent = '\u00d7';
    close.setAttribute('aria-label', t('common.dismiss'));
    close.title = t('common.dismiss');
    close.addEventListener('click', () => toast.remove());

    toast.append(icon, body, close);
    document.body.appendChild(toast);

    // Stays while hovered; otherwise goes after a while.
    let timer = setTimeout(() => toast.remove(), TOAST_MS);
    toast.addEventListener('mouseenter', () => clearTimeout(timer));
    toast.addEventListener('mouseleave', () => { timer = setTimeout(() => toast.remove(), TOAST_MS / 2); });
  }

  window.ChatGPTExport = {
    exportConversations,
    showSavedToast,
    setRowState,
    decorateRow,
    clearBadges,
    // Exposed for tests.
    _internal: { expandLoops, parseLiteral, stripGenUiMarkup, buildZip, crc32, safeFileName, uniqueName, conversationToMarkdown, cleanAssistantText, sniffExtension, randomGap }
  };
})();
