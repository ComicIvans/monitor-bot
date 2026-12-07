const fs = require('fs');
const { writeFileAtomic } = require('./fsutil');

/**
 * Persistencia del estado en un JSON. La escritura es atómica (fichero temporal + rename)
 * y un fichero corrupto se aparta (.corrupt-<fecha>) en vez de perderse en silencio.
 */
function createStore(file, log) {
    const backupCorrupt = () => {
        const backup = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        try {
            fs.renameSync(file, backup);
            return backup;
        } catch {
            try {
                fs.copyFileSync(file, backup);
                return backup;
            } catch {
                return null;
            }
        }
    };

    const load = () => {
        let raw;
        try {
            raw = fs.readFileSync(file, 'utf8');
        } catch (err) {
            if (err.code === 'ENOENT') return {};
            log.error(`No se puede leer ${file}: ${err.message}. Se empieza con estado vacío.`);
            return {};
        }
        try {
            const data = JSON.parse(raw);
            if (data && typeof data === 'object' && !Array.isArray(data)) return data;
            throw new Error('el contenido no es un objeto');
        } catch (err) {
            const backup = backupCorrupt();
            log.error(`${file} está corrupto (${err.message}). `
                + (backup ? `Copia guardada en ${backup}.` : 'No se pudo guardar una copia; se sobrescribirá.')
                + ' Se empieza con estado vacío.');
            return {};
        }
    };

    /** Lanza si no se puede escribir: quien llama decide cómo avisar. */
    const save = (data) => writeFileAtomic(file, JSON.stringify(data, null, 2));

    return { load, save, file };
}

module.exports = { createStore };
