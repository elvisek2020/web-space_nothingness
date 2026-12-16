import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const AI_DIR = join(import.meta.dirname, "../../app/static/js/ai");

function listJs(dir) {
    return readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return listJs(path);
        return name.endsWith(".js") ? [path] : [];
    });
}

// TEST-2: comments are found by a tokenizer, never by regular expressions. A regex
// stripper that removes /* … */ before // lets a line comment with a glob (`// visuals/**`)
// open a fake block comment that swallows real code up to the next `*/`. The oxc parser
// of rolldown (a dependency of vite/vitest) reports exact comment ranges; without it a
// small state machine that knows strings, templates and regex literals takes over.
let parseSync = null;
try {
    ({ parseSync } = await import("rolldown/utils"));
} catch {
    parseSync = null;
}

/** Comment ranges [start, end) of a source, from the oxc parser. */
function parserComments(source, name) {
    const result = parseSync(name, source, { sourceType: "module" });
    if (result.errors?.length) throw new Error(`${name}: ${result.errors[0].message}`);
    return result.comments.map((comment) => [comment.start, comment.end]);
}

const REGEX_AFTER_WORD = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);

/** Comment ranges [start, end) from a state machine (fallback when the parser is missing). */
function scannedComments(source) {
    const ranges = [];
    const templateDepth = []; // brace depth at which each open `${` returns to its template
    let braces = 0;
    let previous = ""; // last significant token class: "value" (division follows) or "op"
    let i = 0;
    const n = source.length;
    const readTemplate = () => {
        // at the char after ` or after the } that closes a substitution
        while (i < n) {
            const c = source[i];
            if (c === "\\") {
                i += 2;
            } else if (c === "`") {
                i += 1;
                previous = "value";
                return;
            } else if (c === "$" && source[i + 1] === "{") {
                i += 2;
                templateDepth.push(braces);
                braces += 1;
                previous = "op";
                return;
            } else {
                i += 1;
            }
        }
    };
    while (i < n) {
        const c = source[i];
        const d = source[i + 1];
        if (c === "/" && d === "/") {
            const start = i;
            while (i < n && source[i] !== "\n") i += 1;
            ranges.push([start, i]);
        } else if (c === "/" && d === "*") {
            const start = i;
            const close = source.indexOf("*/", i + 2);
            i = close < 0 ? n : close + 2;
            ranges.push([start, i]);
        } else if (c === "'" || c === '"') {
            i += 1;
            while (i < n && source[i] !== c && source[i] !== "\n") i += source[i] === "\\" ? 2 : 1;
            i += 1;
            previous = "value";
        } else if (c === "`") {
            i += 1;
            readTemplate();
        } else if (c === "/") {
            if (previous === "value") {
                i += 1;
                previous = "op";
            } else {
                // regex literal (with classes, where / does not end it)
                i += 1;
                let inClass = false;
                while (i < n && source[i] !== "\n") {
                    const r = source[i];
                    if (r === "\\") {
                        i += 2;
                        continue;
                    }
                    if (r === "[") inClass = true;
                    else if (r === "]") inClass = false;
                    else if (r === "/" && !inClass) break;
                    i += 1;
                }
                i += 1;
                while (i < n && /[a-z]/i.test(source[i])) i += 1;
                previous = "value";
            }
        } else if (/[A-Za-z_$0-9]/.test(c)) {
            const start = i;
            while (i < n && /[A-Za-z_$0-9]/.test(source[i])) i += 1;
            previous = REGEX_AFTER_WORD.has(source.slice(start, i)) ? "op" : "value";
        } else if (c === ")" || c === "]") {
            i += 1;
            previous = "value";
        } else if (c === "{") {
            braces += 1;
            i += 1;
            previous = "op";
        } else if (c === "}") {
            braces -= 1;
            i += 1;
            if (templateDepth.length && templateDepth[templateDepth.length - 1] === braces) {
                templateDepth.pop();
                readTemplate();
            } else {
                previous = "op";
            }
        } else if (/\s/.test(c)) {
            i += 1;
        } else {
            i += 1;
            previous = "op";
        }
    }
    return ranges;
}

/**
 * Source without comments (each comment character becomes a space, newlines stay, so
 * offsets and line numbers do not move): prose in comments never trips the rules and
 * code is never swallowed by something that only looks like a comment.
 */
function stripComments(source, name = "source.js") {
    const ranges = parseSync ? parserComments(source, name) : scannedComments(source);
    let out = "";
    let cursor = 0;
    for (const [start, end] of ranges) {
        out += source.slice(cursor, start);
        out += source.slice(start, end).replace(/[^\n]/g, " ");
        cursor = end;
    }
    return out + source.slice(cursor);
}

function code(path) {
    return stripComments(readFileSync(path, "utf8"), path);
}

/** Rule violations of one source text (in memory or a file); topLevel = pure modules. */
function violations(source, { topLevel = true, name = "source.js" } = {}) {
    const stripped = stripComments(source, name);
    const found = [];
    if (topLevel) {
        if (/from\s+["']three["']/.test(stripped)) found.push("three import");
        if (/import\(\s*["']three["']\s*\)/.test(stripped)) found.push("dynamic three import");
        if (/\bwindow\b/.test(stripped)) found.push("window");
        if (/\bdocument\b/.test(stripped)) found.push("document");
        if (/\bTHREE\./.test(stripped)) found.push("THREE.");
    }
    // unseeded randomness and lookAt: the raw text (comments included) and the code
    if (/Math\.random/.test(source) || /Math\.random/.test(stripped)) found.push("Math.random");
    if (/\.lookAt\(/.test(source) || /\.lookAt\(/.test(stripped)) found.push("lookAt");
    return found;
}

const allFiles = listJs(AI_DIR);
const topLevel = allFiles.filter((path) => !relative(AI_DIR, path).includes("/"));

describe("ai/ purity rules (doc 03, 3)", () => {
    it("finds the pure modules", () => {
        expect(topLevel.length).toBeGreaterThanOrEqual(9);
    });

    it.each(topLevel.map((path) => [relative(AI_DIR, path), path]))("%s does not use three, window or document", (name, path) => {
        const source = code(path);
        expect(source).not.toMatch(/from\s+["']three["']/);
        expect(source).not.toMatch(/import\(\s*["']three["']\s*\)/);
        expect(source).not.toMatch(/\bwindow\b/);
        expect(source).not.toMatch(/\bdocument\b/);
        expect(source).not.toMatch(/\bTHREE\./);
    });

    it.each(allFiles.map((path) => [relative(AI_DIR, path), path]))("%s has no unseeded randomness and no lookAt", (name, path) => {
        const source = readFileSync(path, "utf8");
        expect(source).not.toMatch(/Math\.random/);
        expect(source).not.toMatch(/\.lookAt\(/);
    });
});

describe("ai/ purity: comment stripper (TEST-2)", () => {
    it.each(allFiles.map((path) => [relative(AI_DIR, path), path]))("%s keeps every import line", (name, path) => {
        const source = readFileSync(path, "utf8");
        const stripped = code(path);
        expect(stripped.length).toBe(source.length);
        const importLines = source.split("\n").filter((line) => /^import\s/.test(line));
        const kept = stripped.split("\n").filter((line) => /^import\s/.test(line));
        expect(kept).toEqual(importLines);
    });

    it("a line comment with a glob does not hide the code after it (in-memory copy)", () => {
        const path = topLevel.find((file) => file.endsWith("hearing.js")) ?? topLevel[0];
        const original = readFileSync(path, "utf8");
        expect(violations(original, { name: path })).toEqual([]);
        const injected = `${original}
// shared helpers live in visuals/** and world/**
export function injectedForTest() {
    return window.innerWidth * Math.random();
}
/* a later block comment that the regex stripper would pair with the glob above */
`;
        const found = violations(injected, { name: path });
        expect(found).toContain("window");
        expect(found).toContain("Math.random");
        // the stripped copy still holds the injected code
        expect(stripComments(injected, path)).toContain("window.innerWidth * Math.random()");
    });

    it("keeps strings, templates and regex literals that look like comments", () => {
        const source = [
            "const url = \"http://example.test/*\"; // trailing",
            "const glob = 'visuals/**';",
            "const t = `a // b ${1 + /* inner */ 2} /* c */`;",
            "const re = /\\/\\*[^*]*\\*\\//g;",
            "const half = 4 / 2; /* block */ const x = half;",
        ].join("\n");
        const stripped = stripComments(source);
        expect(stripped).toContain("\"http://example.test/*\"");
        expect(stripped).toContain("'visuals/**'");
        expect(stripped).toContain("`a // b ${1 + ");
        expect(stripped).toContain(" 2} /* c */`");
        expect(stripped).toContain("/\\/\\*[^*]*\\*\\//g");
        expect(stripped).toContain("const x = half;");
        expect(stripped).not.toContain("trailing");
        expect(stripped).not.toContain("inner");
        expect(stripped).not.toContain("block");
        expect(scannedComments(source).length).toBe(3);
    });

    it("the fallback scanner finds the same comments as the parser in every ai/** file", () => {
        if (!parseSync) return;
        for (const path of allFiles) {
            const source = readFileSync(path, "utf8");
            expect(scannedComments(source), relative(AI_DIR, path)).toEqual(parserComments(source, path));
        }
    });
});
