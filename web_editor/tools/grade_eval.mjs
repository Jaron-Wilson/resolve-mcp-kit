// The exact grade math for a list of colors, and the same colors through the baked LUT (stdin JSON
// {grade, colors, cube}, stdout JSON {math, lut}). Used by the color check.
import { gradeFromJSON, applyGrade, parseCube, sampleLut } from "../static/js/grade.js";
let input = "";
for await (const chunk of process.stdin) input += chunk;
const { grade, colors, cube } = JSON.parse(input);
const g = gradeFromJSON(grade);
const lut = cube ? parseCube(cube) : null;
const math = colors.map((c) => applyGrade(g, c).map((v) => Math.min(1, Math.max(0, v))));
const viaLut = lut ? colors.map((c) => sampleLut(lut, c[0], c[1], c[2], [0, 0, 0]).map((v) => Math.min(1, Math.max(0, v)))) : [];
process.stdout.write(JSON.stringify({ math, lut: viaLut }));
