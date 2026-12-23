/* Bundles the editor library (ProseMirror, MIT) into public/vendor/prosemirror.mjs.
   The result is committed, so running or deploying the app needs no build step.
   Run `node scripts/build-vendor.mjs` after changing a prosemirror-* version in package.json. */
import { build } from "esbuild";
import { readFileSync } from "node:fs";
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const vers = Object.entries(pkg.devDependencies).filter(([k]) => k.startsWith("prosemirror-")).map(([k, v]) => `${k}@${v}`).join(" ");
await build({
  stdin: { resolveDir: new URL("..", import.meta.url).pathname, contents: `
    export { EditorState, Plugin, PluginKey, TextSelection, NodeSelection, AllSelection, Selection } from "prosemirror-state";
    export { EditorView } from "prosemirror-view";
    export { Schema, Fragment, Slice, DOMParser, DOMSerializer } from "prosemirror-model";
    export { history, undo, redo, undoDepth, redoDepth, closeHistory } from "prosemirror-history";
    export { keymap } from "prosemirror-keymap";
    export { baseKeymap, toggleMark, chainCommands, deleteSelection, joinBackward, selectAll } from "prosemirror-commands";
    export { InputRule, inputRules, undoInputRule } from "prosemirror-inputrules";` },
  bundle: true, format: "esm", minify: true, target: "es2022", legalComments: "none",
  banner: { js: `/* ${vers} | MIT License, Copyright (C) 2015-2017 by Marijn Haverbeke and others | built by scripts/build-vendor.mjs */` },
  outfile: new URL("../public/vendor/prosemirror.mjs", import.meta.url).pathname,
});
