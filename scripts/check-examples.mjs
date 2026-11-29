#!/usr/bin/env node
// Worked-example checker: binds the RDF examples in the site's pages to
// `vocab.ttl`.
//
// Four pages (`spec.html`, `interop.html`, `migration.html`, `paper.html`)
// carry Turtle example blocks in `<pre>` elements — documents a reader
// copy-pastes into a Pod or a client. The three existing checkers say
// nothing about them: `check-vocab.mjs` proves the *tables* in `vocab.html`
// restate the Turtle and that elsewhere `agent:` terms are *mentioned*
// correctly — a mention is a term name in prose, not a triple in an
// example — and `check-links.mjs`/`check-version.mjs` never look inside a
// `<pre>`. So an example could rename a term, mistype a namespace IRI
// (`@prefix agent: <...vocab>` with a wrong character), or write
// `agent:importance "0.8"` where the vocabulary declares `xsd:decimal`,
// and every gate stayed green while a reader pasting that example broke at
// parse time. This script is the missing comparison: parse the Turtle,
// parse each example block, exit 1 naming every way the example disagrees
// with the vocabulary.
//
// What an "example" is here is deliberately narrow, so prose mentioning a
// term — including the directory-tree and signature blocks spec.html carries
// — is never counted as Turtle: a `<pre>` block is an example only when it
// declares `@prefix agent:` itself, and what is then checked is exactly that
// block's Turtle. The comparison is then, per block: the `agent:` prefix
// IRI is canonical for its publisher (a registry independent of `vocab.ttl`,
// as in `check-vocab.mjs`); every `agent:` term the block uses is declared
// in `vocab.ttl`; and every object the block gives such a term conforms to
// the range `vocab.ttl` declares for it — a `\"...\"` literal with a datatype
// other than the declared range, a numeric literal for a non-numeric range,
// an IRI object for a literal range, and a term used as the subject of a
// triple the vocabulary types as a property (and vice versa) each fail.
// Python template placeholders (`agent:content "{content}"`) are skipped
// rather than misread as Turtle literals; the instance still has to name a
// declared term in a declared place.
//
// Known-positive: `node scripts/check-examples.mjs --self-test` runs every
// comparison against a small fixture (one conforming block, one block with
// only a placeholder) and then once per planted defect. A check whose
// failure path cannot fire would pass this repo by accident; the arms are
// what stop that. The self-test then falls through to the live pages, like
// `check-vocab.mjs`.
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { CANONICAL_PREFIXES, parseTtl } from "./check-vocab.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8");

const stripTags = (s) => (s ?? "").replace(/<[^>]*>/g, "");
const unescapeHtml = (s) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, "&");

// One `<pre>` body as the reader sees it in the source. `data-copy` anchors
// (the ids `script.js` copies) do not change what the bytes say.
export function preBlocks(html) {
  return [...html.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/g)].map((m) => unescapeHtml(stripTags(m[1])));
}

// A block is a Turtle example only when it declares the vocabulary's own
// prefix. Blocks without it (directory trees, signatures, shell output)
// mention terms in prose and are not checked as RDF.
const declaresAgentPrefix = (block) => /@prefix\s+agent:\s*</.test(block);

// How to read a literal after its predicate, so a typed literal is not
// collapsed into the same shape as a plain one. Returns the object shape
// the reader pastes: "integer" | "decimal" | "string" | "datatype:<iri>" |
// "iri" | "blank" | "term:<compact>" | "hole" | null when the text after
// the predicate is not a readable object at all.
export function objectOf(block, index) {
  const rest = block.slice(index).replace(/^\s+/, "");
  if (rest.startsWith("{")) return "hole"; // template placeholder, e.g. "{content}"
  if (rest.startsWith("[")) return "blank";
  if (rest.startsWith("<")) return "iri";
  if (rest.startsWith('"')) {
    const m = /^"((?:\\.|[^"\\])*)"(?:\^\^([A-Za-z0-9_]+:[A-Za-z0-9_-]+))?/.exec(rest);
    if (!m) return null;
    if (m[2]) return `datatype:${m[2]}`;
    if (/^[+-]?\d+$/.test(m[1])) return "integer";
    if (/^[+-]?\d*\.\d+$/.test(m[1])) return "decimal";
    return "string";
  }
  if (/^\d+\.\d+/.test(rest)) return "decimal";
  if (/^\d+/.test(rest)) return "integer";
  const term = /^([A-Za-z0-9_]+):([A-Za-z0-9_-]+)/.exec(rest);
  if (term) return `term:${term[1]}:${term[2]}`;
  return null;
}

// Does an object shape conform to the range `vocab.ttl` declares? `range`
// is a compact name such as `xsd:string` or `agent:CapabilitySet`, or null
// when the term declares no range at all (classes are rejected separately).
export function fitsRange(shape, range) {
  if (shape === "hole" || shape === "blank") return true; // nothing to conform
  if (shape === null) return false;
  if (range === "xsd:string") return shape === "string";
  if (range === "xsd:decimal") return shape === "decimal" || shape === "integer" || shape === "datatype:xsd:decimal";
  if (range === "xsd:integer") return shape === "integer" || shape === "datatype:xsd:integer";
  if (range === "xsd:anyURI") return shape === "iri";
  if (range === "xsd:base64Binary") return shape === "datatype:xsd:base64Binary";
  if (range && range.startsWith("agent:")) return shape === "iri" || shape.startsWith("term:agent:");
  return false;
}

// One statement is one subject with one or more predicate–object pairs:
// `subject pred object ; pred2 object2 .` Reading a block this way, rather
// than by the nearest punctuation before a term, is what tells a class in
// object position (`a agent:Thing`) from a class used as a predicate, and
// a property in predicate position from one used as a subject.
// Statements are grouped by their terminating `.`, and a new subject only
// starts after one — a `;`-separated pair shares it, so it is never
// mistaken for a subject. The terminating `.` is the one after a full
// statement's close, never the decimal point inside a literal or a version
// string: splitting must walk the text, not match on the character.
export function statements(block) {
  const out = [];
  const body = block
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("@prefix") && !l.startsWith("@base") && !l.startsWith("#"))
    .join(" ");
  // Walk one statement at a time, tracking whether we are inside a quoted
  // string or an IRI, so a `.` only terminates at the top level.
  const chunks = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    cur += ch;
    if (ch === '"' && (i === 0 || body[i - 1] !== "\\")) depth = depth ? 0 : 1;
    else if (ch === "<" && depth === 0) depth = 2;
    else if (ch === ">") depth = 0;
    else if (ch === "." && depth === 0) {
      chunks.push(cur.slice(0, -1));
      cur = "";
    }
  }
  if (cur.trim()) chunks.push(cur);
  for (const stmt of chunks) {
    const s = stmt.trim();
    if (!s) continue;
    const sp = s.indexOf(" ");
    if (sp < 0) continue;
    const subject = s.slice(0, sp);
    const pairs = [];
    for (const seg of s.slice(sp + 1).split(/;\s*/)) {
      const t = seg.trim();
      const i = t.indexOf(" ");
      if (i < 0) continue;
      pairs.push({ predicate: t.slice(0, i), object: t.slice(i + 1).trim() });
    }
    out.push({ subject, pairs });
  }
  return out;
}

// The whole check, side-effect free so --self-test can drive it with
// fixtures. `pages` is {rel: html}; `ttlText` is `vocab.ttl`.
export function checkExamples(ttlText, pages, opts = {}) {
  const canonical = opts.canonicalPrefixes ?? CANONICAL_PREFIXES;
  const { terms } = parseTtl(ttlText);
  const failures = [];

  for (const [rel, html] of Object.entries(pages)) {
    preBlocks(html).forEach((block, i) => {
      if (!declaresAgentPrefix(block)) return;
      const where = `${rel} example ${i + 1}`;

      // (1) The vocabulary's own prefix, canonical for its publisher.
      // Other prefixes belong to other publishers and are not in this
      // registry; the vocabulary binds only the prefix it owns.
      for (const m of block.matchAll(/^@prefix\s+agent:\s*<([^>]*)>\s*\./gm)) {
        const want = canonical.agent;
        if (m[1] !== want) {
          failures.push(`${where}: @prefix agent: declares <${m[1]}> not the canonical <${want}>`);
        }
      }

      // (2) Every `agent:` term the block names is declared, (3) each use
      // is in a position the vocabulary allows, and (4) each object
      // conforms to the term's declared range.
      const subjectAgent = (tok) => (/^agent:([A-Za-z0-9_-]+)/.exec(tok) ?? [])[1] ?? null;
      for (const name of [...new Set([...block.matchAll(/\bagent:([A-Za-z0-9_-]+)/g)].map((m) => m[1]))]) {
        if (!( `agent:${name}` in terms)) failures.push(`${where}: uses agent:${name}, which vocab.ttl does not declare`);
      }
      for (const st of statements(block)) {
        const subj = subjectAgent(st.subject);
        if (subj) {
          const t = terms[`agent:${subj}`];
          const isClass = t && t.types.some((x) => x === "rdfs:Class" || x === "owl:Class");
          const isProp = t && t.types.some((x) => x === "rdf:Property" || (x.startsWith("owl:") && x.endsWith("Property")));
          if (isProp && !isClass) {
            failures.push(`${where}: agent:${subj} is a ${t.types.join(", ")} in vocab.ttl and cannot be the subject of a triple`);
          }
        }
        for (const pair of st.pairs) {
          const pn = subjectAgent(pair.predicate);
          if (!pn) continue;
          const t = terms[`agent:${pn}`];
          if (!t) continue;
          const isClass = t.types.some((x) => x === "rdfs:Class" || x === "owl:Class");
          const isProp = t.types.some((x) => x === "rdf:Property" || (x.startsWith("owl:") && x.endsWith("Property")));
          if (isClass && !isProp) {
            failures.push(`${where}: agent:${pn} is a class in vocab.ttl and cannot be the predicate of a triple`);
          }
          const range = t.range[0] ?? null;
          if (range === null) {
            failures.push(`${where}: agent:${pn} is used as a predicate but vocab.ttl declares no rdfs:range for it`);
            continue;
          }
          const shape = pair.object.startsWith('"') || /^\d/.test(pair.object) || pair.object.startsWith("<") || pair.object.startsWith("[") || pair.object.startsWith("{")
            ? objectOf(pair.object, 0)
            : (/^([A-Za-z0-9_]+):([A-Za-z0-9_-]+)/.exec(pair.object) ? `term:${/^([A-Za-z0-9_]+):([A-Za-z0-9_-]+)/.exec(pair.object)[1]}:${/^([A-Za-z0-9_]+):([A-Za-z0-9_-]+)/.exec(pair.object)[2]}` : null);
          if (!fitsRange(shape, range)) {
            failures.push(`${where}: agent:${pn} takes "${shape ?? "unreadable"}" but vocab.ttl declares range "${range}"`);
          }
        }
      }
    });
  }

  return { failures };
}

// ------------------------------------------------------------------ fixtures

// Two blocks: one a conforming example (class subject, typed and untyped
// literals, an IRI object), one whose only literal is a template hole. The
// arms then plant one defect each, so every comparison above is exercised
// against known-good bytes rather than against the live pages.
const FIXTURE_TTL = [
  `@prefix agent: <https://awkronos.github.io/web/vocab#> .`,
  `@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .`,
  `@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .`,
  `@prefix owl: <http://www.w3.org/2002/07/owl#> .`,
  `@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .`,
  ``,
  `agent:Thing`,
  `    a rdfs:Class, owl:Class ;`,
  `    rdfs:comment "A class."@en .`,
  ``,
  `agent:size`,
  `    a rdf:Property, owl:DatatypeProperty ;`,
  `    rdfs:domain agent:Thing ;`,
  `    rdfs:range xsd:decimal ;`,
  `    rdfs:comment "How big."@en .`,
  ``,
  `agent:label`,
  `    a rdf:Property, owl:DatatypeProperty ;`,
  `    rdfs:range xsd:string ;`,
  `    rdfs:comment "A name."@en .`,
].join("\n");

const FIXTURE_PAGE = [
  `<pre>@prefix agent: &lt;https://awkronos.github.io/web/vocab#&gt; .`,
  `@prefix xsd: &lt;http://www.w3.org/2001/XMLSchema#&gt; .`,
  ``,
  `&lt;&gt; a agent:Thing ;`,
  `    agent:size "0.8"^^xsd:decimal ;`,
  `    agent:label "big" .</pre>`,
  `<pre>@prefix agent: &lt;https://awkronos.github.io/web/vocab#&gt; .`,
  ``,
  `&lt;&gt; a agent:Thing ;`,
  `    agent:label "{name}" .</pre>`,
  // A block with no @prefix agent: is prose, not Turtle, and stays unchecked
  // even though it says the words "agent:Thing".
  `<pre>/tree/  # a layout mentioning agent:Thing</pre>`,
].join("\n");

function fixture() {
  return { ttl: FIXTURE_TTL, pages: { "fixture.html": FIXTURE_PAGE } };
}

const ARMS = [
  {
    name: "an example using a term the vocabulary never declared",
    mutate: (f) => f.pages["fixture.html"] = f.pages["fixture.html"].replace("agent:label \"big\"", "agent:weight \"big\""),
    expect: /uses agent:weight, which vocab\.ttl does not declare/,
  },
  {
    name: "an example with a mistyped namespace IRI",
    mutate: (f) => f.pages["fixture.html"] = f.pages["fixture.html"].replace("https://awkronos.github.io/web/vocab#", "https://awkronos.github.io/web/vocb#", 1),
    expect: /example 1: @prefix agent: declares <https:\/\/awkronos\.github\.io\/web\/vocb#> not the canonical/,
  },
  {
    name: "an example prefix no publisher registry knows",
    mutate: (f) => f.pages["fixture.html"] = f.pages["fixture.html"].replace('@prefix xsd: &lt;http://www.w3.org/2001/XMLSchema#&gt; .', '@prefix agent: &lt;https://example.com/agent#&gt; .'),
    expect: /example 1: @prefix agent: declares <https:\/\/example\.com\/agent#> not the canonical/,
  },
  {
    name: "a decimal range given a string literal",
    mutate: (f) => f.pages["fixture.html"] = f.pages["fixture.html"].replace('agent:size "0.8"^^xsd:decimal', 'agent:size "big"'),
    expect: /agent:size takes "string" but vocab\.ttl declares range "xsd:decimal"/,
  },
  {
    name: "a decimal range given the wrong datatype",
    mutate: (f) => f.pages["fixture.html"] = f.pages["fixture.html"].replace('^^xsd:decimal', '^^xsd:integer'),
    expect: /agent:size takes "datatype:xsd:integer" but vocab\.ttl declares range "xsd:decimal"/,
  },
  {
    name: "a numeric literal for a string range",
    mutate: (f) => f.pages["fixture.html"] = f.pages["fixture.html"].replace('agent:label "big"', "agent:label 42"),
    expect: /agent:label takes "integer" but vocab\.ttl declares range "xsd:string"/,
  },
  {
    name: "an IRI object for a literal range",
    mutate: (f) => f.pages["fixture.html"] = f.pages["fixture.html"].replace('agent:label "big" .', 'agent:label &lt;https://example.com/x&gt; .'),
    expect: /agent:label takes "iri" but vocab\.ttl declares range "xsd:string"/,
  },
  {
    name: "a class used as a predicate",
    mutate: (f) => f.pages["fixture.html"] = f.pages["fixture.html"].replace('agent:size "0.8"^^xsd:decimal', "agent:Thing \"0.8\"^^xsd:decimal"),
    expect: /agent:Thing is a class in vocab\.ttl and cannot be the predicate of a triple/,
  },
  {
    name: "a property used as a subject",
    mutate: (f) => f.pages["fixture.html"] = f.pages["fixture.html"].replace("&lt;&gt; a agent:Thing ;", "agent:size a agent:Thing ;"),
    expect: /agent:size is a rdf:Property, owl:DatatypeProperty in vocab\.ttl and cannot be the subject of a triple/,
  },
];

// ----------------------------------------------------------------------- main

function selfTest() {
  const base = fixture();
  const clean = checkExamples(base.ttl, base.pages);
  if (clean.failures.length !== 0) {
    console.error(`self-test FAILED: the clean fixture is not clean (${clean.failures.length}): ${clean.failures.join(" | ")}`);
    return 1;
  }

  for (const arm of ARMS) {
    const f = fixture();
    arm.mutate(f);
    const failures = checkExamples(f.ttl, f.pages).failures;
    if (!failures.some((x) => arm.expect.test(x))) {
      console.error(`self-test FAILED: arm "${arm.name}" was not caught (got ${failures.length} unrelated: ${failures.slice(0, 2).join(" | ")})`);
      return 1;
    }
    console.log(`examples self-test: arm "${arm.name}" caught: ${failures.find((x) => arm.expect.test(x))}`);
  }
  console.log(`examples self-test: ${ARMS.length} arms`);

  // Fall through to the live pages, exactly as the non-flag run below does.
  return runLive();
}

function runLive() {
  const pages = {};
  for (const e of readdirSync(ROOT, { withFileTypes: true })) {
    if (e.isFile() && e.name.endsWith(".html")) pages[e.name] = read(e.name);
  }
  if (!existsSync(path.join(ROOT, "vocab.ttl"))) {
    console.error("examples check: vocab.ttl is missing");
    return 1;
  }
  const { failures } = checkExamples(read("vocab.ttl"), pages);
  if (failures.length) {
    console.error(`example drift (${failures.length}):\n  ` + failures.join("\n  "));
    return 1;
  }
  let examples = 0;
  for (const html of Object.values(pages)) {
    examples += preBlocks(html).filter(declaresAgentPrefix).length;
  }
  console.log(`worked examples conform to vocab.ttl: ${examples} example blocks in ${Object.keys(pages).length} pages`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(process.argv.includes("--self-test") ? selfTest() : runLive());
}
