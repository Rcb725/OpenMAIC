import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pngToIco from 'png-to-ico';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, '..');
const source = path.join(desktop, 'assets', 'icon.png');
const output = path.join(desktop, 'build', 'icon.ico');

fs.mkdirSync(path.dirname(output), { recursive: true });
const ico = await pngToIco(source);
fs.writeFileSync(output, ico);
console.log('Generated ' + output);
