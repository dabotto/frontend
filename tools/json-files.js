const {mkdir, readFile, rename, writeFile} = require('node:fs/promises');
const {dirname} = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');

async function writeJson(file, value, replacer) {
    await mkdir(dirname(file), {recursive: true});
    await writeFile(file + '.tmp', JSON.stringify(value, replacer, 2) + '\n', {encoding: 'utf8'});
    for (var attempt = 0; ; attempt++) {
        try {
            await rename(file + '.tmp', file);
            return;
        } catch (error) {
            if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 6) throw error;
            var wait = 100 * 2 ** attempt;
            console.warn('JSON output: temporary JSON replacement failure (' + error.code + '); retry ' + (attempt + 1) + '/6 in ' + wait + ' ms.');
            await delay(wait);
        }
    }
}

async function readJson(file) {
    try {
        return JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

module.exports = {readJson, writeJson};
