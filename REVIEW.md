# What to look for in a review

Each line comes from a bug fixed here or a rule of this project.

1. **Contrast holds for extreme seeds in both modes.** A near-black seed once gave invisible buttons and focus rings (bb1695d).
2. **Contrast is measured with the normative WCAG weights,** not general XYZ luminance (0a1a682).
3. **A failed quality check stops the output.** It is never written, and the format is never switched in silence (`PROJECT.md`).
4. **Every prompt has a flag, and fails at once without a terminal** with the name of that flag (a23d843).
5. **Generated text matches the options chosen.** Notes about the default theme do not appear with a custom palette (295b14d).
6. **Generated docs list only skills found on disk** after the installer ran. Its exit code is not proof (`PROJECT.md`).
7. **One artifact goes through all checks and is the one published.** Nothing is packed again in between (e1602c1).
8. **CLI tables come from `OPTION_CONTRACT`,** never edited by hand (4cdb359).
9. **Edits are in the masters,** `CSS/` and `palette/`, not in the synced copies (`AGENTS.md`).
10. **Docs claim only what a command showed.** A local pass is not a claim about npm (ce98b05).
11. **No Tailwind,** and only `-` as a dash, in the repository and in what it generates (`AGENTS.md`).
