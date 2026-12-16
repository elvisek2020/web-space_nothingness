// [INT] Source rules over app/static/js (05 §7.2): light sites only in the light pool,
// no Math.random or Object3D.lookAt in the AI and the world generator, a three-free
// generator, (F2) no way back to the deleted legacy paths (no engine flags, no import of a
// deleted legacy module) and the CSP security baseline (no eval, no inline styles or HTML
// strings from JS, module workers from 'self' only). UI-M1 (hotfix v7.1): no native
// confirm / alert / prompt: the game asks in its own modal dialog (ui/dialog.js).
//
// TEST-2: comments are removed by a small lexer that knows strings, template literals
// (with nested ${ }) and regular expression literals. The old two-regex version removed
// /* … */ first: a line comment holding a glob such as `visuals/**` then opened a fake block
// comment up to the next JSDoc "*/" and whole files (imports included) dropped out of every
// rule. A guard test checks that every import and export line survives.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../app/static/js");

function sources(dir = ROOT) {
    const out = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...sources(path));
        else if (entry.name.endsWith(".js")) out.push(path);
    }
    return out;
}

/** Keywords after which a "/" starts a regular expression, not a division. */
const REGEX_AFTER_WORDS = new Set([
    "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await",
]);
const IDENTIFIER = /[A-Za-z0-9_$]/;

/**
 * JavaScript source without comments. Strings, template literals (nested ${ } included) and
 * regular expression literals are copied unchanged; a block comment becomes its newlines (or
 * one space), so line numbers and token boundaries stay.
 * @param {string} source
 * @returns {string}
 */
export function stripComments(source) {
    let out = "";
    let i = 0;
    const n = source.length;
    // Last significant token class: "" start, "a" operand (identifier, number, string,
    // template, regex), otherwise the punctuation character itself.
    let prev = "";
    let word = "";
    let depth = 0;
    const templates = [];

    const operand = (text) => {
        out += text;
        prev = "a";
        word = "";
    };
    // Reads template text from i up to the closing backtick or the next "${".
    const readTemplate = () => {
        while (i < n) {
            const c = source[i];
            if (c === "\\") {
                out += source.slice(i, i + 2);
                i += 2;
            } else if (c === "`") {
                i += 1;
                operand("`");
                return;
            } else if (c === "$" && source[i + 1] === "{") {
                out += "${";
                i += 2;
                templates.push(depth);
                depth += 1;
                prev = "{";
                word = "";
                return;
            } else {
                out += c;
                i += 1;
            }
        }
    };
    const regexAllowed = () => {
        if (prev === "") return true;
        if (prev === "a") return REGEX_AFTER_WORDS.has(word);
        return prev !== ")" && prev !== "]" && prev !== "}";
    };

    while (i < n) {
        const c = source[i];
        const next = source[i + 1];
        if (c === "/" && next === "/") {
            while (i < n && source[i] !== "\n") i += 1;
            continue;
        }
        if (c === "/" && next === "*") {
            const end = source.indexOf("*/", i + 2);
            const stop = end < 0 ? n : end + 2;
            const newlines = source.slice(i, stop).replace(/[^\n]/g, "");
            out += newlines || " ";
            i = stop;
            continue;
        }
        if (c === "\"" || c === "'") {
            let j = i + 1;
            while (j < n && source[j] !== c && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1;
            const text = source.slice(i, j + 1);
            i = j + 1;
            operand(text);
            continue;
        }
        if (c === "`") {
            out += c;
            i += 1;
            readTemplate();
            continue;
        }
        if (c === "/" && regexAllowed()) {
            let j = i + 1;
            let inClass = false;
            while (j < n && source[j] !== "\n") {
                const d = source[j];
                if (d === "\\") {
                    j += 2;
                    continue;
                }
                if (d === "[") inClass = true;
                else if (d === "]") inClass = false;
                else if (d === "/" && !inClass) break;
                j += 1;
            }
            j += 1;
            while (j < n && /[a-z]/i.test(source[j])) j += 1;
            const text = source.slice(i, j);
            i = j;
            operand(text);
            continue;
        }
        if (IDENTIFIER.test(c)) {
            let j = i;
            while (j < n && IDENTIFIER.test(source[j])) j += 1;
            const text = source.slice(i, j);
            i = j;
            out += text;
            prev = "a";
            word = text;
            continue;
        }
        if (c === "{") depth += 1;
        if (c === "}") {
            if (templates.length && depth - 1 === templates[templates.length - 1]) {
                templates.pop();
                depth -= 1;
                out += c;
                i += 1;
                readTemplate();
                continue;
            }
            depth -= 1;
        }
        out += c;
        i += 1;
        if (!/\s/.test(c)) {
            prev = c;
            word = "";
        }
    }
    return out;
}

/** Source of a file without comments (comments may name the forbidden calls). */
function code(path) {
    return stripComments(readFileSync(path, "utf8"));
}

const FILES = sources().map((path) => ({ path, name: relative(ROOT, path).split("\\").join("/") }));
const named = (test) => FILES.filter(({ name }) => test(name));

const DELETED = Object.freeze([
    "station-layout.js", "station-segment.js", "floor-walk.js", "levels.js", "navigation.js", "perception.js",
    "rendering.js", "config/flags.js", "world/legacy-adapter.js", "render/legacy-light-pool.js",
    "render/legacy-specimens.js", "render/lighting-rig.js", "render/post-chain.js",
]);

/**
 * Every rule as (file name, comment-free source) → violated?, so the in-memory injection test
 * below runs exactly the rules the file tests run.
 */
const RULES = Object.freeze({
    lights: (name, src) => name !== "render/light-pool.js"
        && /new\s+THREE\.(PointLight|SpotLight|AmbientLight|HemisphereLight|DirectionalLight|RectAreaLight)\b/.test(src),
    random: (name, src) => (name.startsWith("ai/") || name.startsWith("world/generator/") || name === "enemies.js")
        && /Math\.random\s*\(/.test(src),
    lookAt: (name, src) => (name.startsWith("ai/") || name === "enemies.js" || name === "systems.js")
        && /\.lookAt\s*\(/.test(src),
    generatorThree: (name, src) => name.startsWith("world/generator/") && /from\s+["']three["']/.test(src),
    legacyImport: (name, src) => new RegExp(`["'][./]*(${DELETED.map((file) => file.replace(/[.]/g, "\\.")).join("|")})["']`).test(src),
    engineFlags: (name, src) => /\bENGINE_FLAGS\b|\bctx\.engine\b|\bparseEngineFlags\b/.test(src),
    octagon: (name, src) => /["']legacy-octagon["']/.test(src),
    // CSP (security baseline, app/security.py): script-src 'self' 'nonce-…', style-src without
    // 'unsafe-inline', worker-src 'self'.
    eval: (name, src) => /(^|[^.\w$])eval\s*\(/.test(src),
    newFunction: (name, src) => /\bnew\s+Function\b/.test(src),
    styleAttribute: (name, src) => /setAttribute\(\s*["'`]style["'`]/.test(src),
    innerHtmlWrite: (name, src) => /\.(innerHTML|outerHTML)\s*\+?=(?!=)/.test(src),
    insertHtml: (name, src) => /\binsertAdjacentHTML\b/.test(src),
    documentWrite: (name, src) => /\bdocument\.write(ln)?\s*\(/.test(src),
    styleElement: (name, src) => /createElement\(\s*["'`]style["'`]/.test(src),
    cssText: (name, src) => /\.cssText\s*\+?=(?!=)/.test(src),
    // UI-M1: the browser's own dialogs (a bare call or through window / globalThis / self);
    // methods of other objects (dialog.confirm(…)) and names such as askConfirm( do not match.
    nativeDialog: (name, src) => /(?:^|[^.\w$])(?:(?:window|globalThis|self)\s*\.\s*)?(?:confirm|alert|prompt)\s*\(/.test(src),
    worker: (name, src) => {
        const created = src.match(/new\s+(?:globalThis\.)?Worker\s*\(/g) ?? [];
        const modules = src.match(
            /new\s+(?:globalThis\.)?Worker\s*\(\s*new\s+URL\s*\(\s*["'`]\.\/[^,]*,\s*import\.meta\.url\s*\)\s*,\s*\{\s*type\s*:\s*["']module["']\s*\}\s*\)/g,
        ) ?? [];
        return created.length !== modules.length;
    },
});

function offenders(rule, files = FILES) {
    return files.filter(({ path, name }) => RULES[rule](name, code(path))).map(({ name }) => name);
}

describe("comment stripping (TEST-2)", () => {
    const keptLines = (source) => source.split("\n").filter((line) => /^\s*(import|export)[\s{*"']/.test(line)).length;

    it("keeps every import and export line of every module in app/static/js", () => {
        const lost = [];
        FILES.forEach(({ path, name }) => {
            const raw = readFileSync(path, "utf8");
            const before = keptLines(raw);
            const after = keptLines(code(path));
            if (after !== before) lost.push(`${name}: ${before} → ${after}`);
        });
        expect(lost).toEqual([]);
        expect(FILES.length).toBeGreaterThan(150);
    });

    it("handles globs in line comments, strings, templates and regular expressions", () => {
        const source = [
            "// owns visuals/** and visuals/dressing/*: (glob)",
            "import { a } from \"./a.js\";",
            "const url = \"http://example\"; // tail",
            "const re = /\\/\\*[^*]*\\*\\//g; const half = x / 2 / y;",
            "const t = `// not a comment ${ { a: \"/*\" }.a } /* still text */`;",
            "/**",
            " * JSDoc */",
            "export const b = 1;",
        ].join("\n");
        const stripped = stripComments(source);
        expect(stripped).toContain("import { a } from \"./a.js\";");
        expect(stripped).toContain("\"http://example\";");
        expect(stripped).not.toContain("tail");
        expect(stripped).toContain("/\\/\\*[^*]*\\*\\//g");
        expect(stripped).toContain("x / 2 / y");
        expect(stripped).toContain("`// not a comment ${ { a: \"/*\" }.a } /* still text */`");
        expect(stripped).not.toContain("JSDoc");
        expect(stripped).toContain("export const b = 1;");
        expect(stripped.split("\n")).toHaveLength(source.split("\n").length);
    });

    it("an injection after a glob comment is seen by the rules (in memory, no file is changed)", () => {
        const name = "render/lighting-rig-v7.js";
        const file = FILES.find((entry) => entry.name === name);
        expect(file, name).toBeTruthy();
        const original = readFileSync(file.path, "utf8");
        // The failure mode of the old stripper: a glob in a line comment, code, then a JSDoc end.
        const injected = stripComments([
            "// owns visuals/** and visuals/dressing/*: (glob)",
            "const injectedLight = new THREE.PointLight(0xffffff, 1);",
            "import \"../levels.js\";",
            "const injectedFlags = ENGINE_FLAGS;",
            "element.innerHTML = injectedFlags;",
            "/**",
            " * JSDoc of the next export.",
            " */",
            original,
        ].join("\n"));
        expect(RULES.lights(name, injected)).toBe(true);
        expect(RULES.legacyImport(name, injected)).toBe(true);
        expect(RULES.engineFlags(name, injected)).toBe(true);
        expect(RULES.innerHtmlWrite(name, injected)).toBe(true);
        expect(RULES.lights(name, code(file.path))).toBe(false);
        // the old two-regex stripper hid all four
        const oldStrip = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
        const hidden = oldStrip(["// owns visuals/** glob", "const x = new THREE.PointLight();", "/** doc */"].join("\n"));
        expect(RULES.lights(name, hidden)).toBe(false);
    });
});

describe("source rules (05 §7.2)", () => {
    it("creates lights only in render/light-pool.js (05 §4.4: constant light set)", () => {
        expect(offenders("lights")).toEqual([]);
    });

    it("uses no Math.random in the AI, the enemies and the world generator (determinism)", () => {
        expect(offenders("random")).toEqual([]);
    });

    it("turns enemies, the turret and survivors only through a heading, never Object3D.lookAt (CORR-7)", () => {
        expect(offenders("lookAt")).toEqual([]);
    });

    it("keeps the world generator free of three.js (Worker-ready)", () => {
        expect(offenders("generatorThree")).toEqual([]);
    });
});

describe("F2: the legacy paths are gone (05 §6)", () => {
    it("deleted the legacy modules", () => {
        const names = new Set(FILES.map(({ name }) => name));
        DELETED.forEach((name) => expect(names.has(name), name).toBe(false));
    });

    it("imports none of them and reads no engine flags (?flags= and ENGINE_FLAGS are gone)", () => {
        expect(offenders("legacyImport")).toEqual([]);
        expect(offenders("engineFlags")).toEqual([]);
    });

    it("has no octagon generator branches any more", () => {
        expect(offenders("octagon")).toEqual([]);
    });
});

describe("CSP (security baseline, TEST-3)", () => {
    it.each([
        ["eval", "no eval()"],
        ["newFunction", "no new Function"],
        ["styleAttribute", "no setAttribute(\"style\") (el.style.x is fine)"],
        ["innerHtmlWrite", "no innerHTML/outerHTML assignment (textContent and DOM nodes)"],
        ["insertHtml", "no insertAdjacentHTML"],
        ["documentWrite", "no document.write"],
        ["styleElement", "no <style> elements from JS"],
        ["cssText", "no style.cssText assignment"],
    ])("%s: %s", (rule) => {
        expect(offenders(rule)).toEqual([]);
    });

    it("creates workers only as modules from 'self' (new URL('./…', import.meta.url), { type: 'module' })", () => {
        expect(offenders("worker")).toEqual([]);
        const workers = FILES.filter(({ path }) => /new\s+(?:globalThis\.)?Worker\s*\(/.test(code(path)));
        expect(workers.length).toBeGreaterThan(0);
    });

    it("the CSP rules catch what they forbid", () => {
        const check = (rule, src) => RULES[rule]("x.js", stripComments(src));
        expect(check("eval", "eval(code);")).toBe(true);
        expect(check("eval", "model.evaluate(code); retrieval(x);")).toBe(false);
        expect(check("newFunction", "const f = new Function('a', 'return a');")).toBe(true);
        expect(check("styleAttribute", "el.setAttribute('style', 'color: red');")).toBe(true);
        expect(check("styleAttribute", "el.style.width = '10px';")).toBe(false);
        expect(check("innerHtmlWrite", "el.innerHTML = html;")).toBe(true);
        expect(check("innerHtmlWrite", "el.innerHTML += html;")).toBe(true);
        expect(check("innerHtmlWrite", "return element.innerHTML;")).toBe(false);
        expect(check("insertHtml", "el.insertAdjacentHTML('beforeend', x);")).toBe(true);
        expect(check("documentWrite", "document.write('<b>');")).toBe(true);
        expect(check("styleElement", "document.createElement(\"style\");")).toBe(true);
        expect(check("cssText", "el.style.cssText = 'a: b';")).toBe(true);
        expect(check("worker", "new Worker('worker.js');")).toBe(true);
        expect(check("worker", "new Worker(new URL('./w.js', import.meta.url));")).toBe(true);
        expect(check("worker", "new globalThis.Worker(new URL(`./w.js${q}`, import.meta.url), { type: \"module\" });")).toBe(false);
        expect(check("eval", "// eval(x) in a comment")).toBe(false);
    });
});

describe("UI-M1: the game asks in its own modal dialog", () => {
    it("calls no native confirm, alert or prompt anywhere in app/static/js", () => {
        expect(offenders("nativeDialog")).toEqual([]);
    });

    it("the rule catches the native dialogs and nothing else", () => {
        const check = (src) => RULES.nativeDialog("x.js", stripComments(src));
        expect(check("if (window.confirm(\"Vzdát misi?\")) abandonRun(ctx);")).toBe(true);
        expect(check("if (!confirm('x')) return;")).toBe(true);
        expect(check("globalThis.alert(message);")).toBe(true);
        expect(check("const name = self . prompt ('Jméno');")).toBe(true);
        expect(check("alert(1)")).toBe(true);
        expect(check("await askConfirm({ title });")).toBe(false);
        expect(check("dialog.confirm(options); hud.alert(text);")).toBe(false);
        expect(check("element.setAttribute(\"role\", \"alert\");")).toBe(false);
        expect(check("// window.confirm(\"…\") was here")).toBe(false);
        expect(check("const confirmLabel = \"Vzdát misi\"; dismissConfirm();")).toBe(false);
    });
});
