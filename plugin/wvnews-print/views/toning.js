// Tone Photos: a screen of the Budget tab.

function createToningView({ html, fmt, ui }) {
  function render(s, d) {
    const t = s.toning;
    const busy = !!s.activity;
    const n = t.picked.length;
    return html`
      <div class="toolbar">
        ${ui.action({ label: '‹ Stories', action: 'closeToning' })}
        ${ui.action({ label: 'Refresh', action: 'refreshToning', disabled: busy })}
      </div>
      ${t.photos.length ? ui.section({
        title: 'Photos on open pages',
        count: `${n} of ${t.photos.length}`,
        actions: ui.action({ label: n === t.photos.length ? 'None' : 'All', action: 'pickAllPhotos', disabled: busy }),
        body: html`<div class="list">${t.photos.map((p) => row(p, t, d, busy))}</div>`,
      }) : ui.empty({ title: busy ? 'Looking for photos…' : 'No photos on open pages', text: busy ? '' : 'Open a page with photos on it, then click Refresh.' })}

      ${ui.section({
        title: 'Tone by hand',
        body: html`<div class="stack">
          ${ui.hint('Export copies the ticked photos to “To Tone”. Tone them, save them in “Finished” with the end of the file name (tone-…) as it is, then import. Size and crop on the page stay.')}
          <div class="button-row">
            ${ui.button({ label: 'Export', action: 'exportPhotos', variant: 'primary', disabled: busy || !n })}
            ${ui.button({ label: 'Import Finished', action: 'importPhotos', variant: 'secondary', disabled: busy })}
          </div>
          ${ui.hint(t.folder ? `Folder: ${t.folder.name}` : 'You choose the folder the first time.')}
          ${t.folder ? html`<div class="chip-row">${ui.action({ label: 'Change Folder', action: 'chooseToningFolder', disabled: busy })}</div>` : ''}
        </div>`,
      })}

      ${ui.section({
        title: 'Tone automatically (beta)',
        body: html`<div class="stack">
          ${ui.hint('The website opens up dark photos, sharpens them and converts them for newsprint. Check each one before the page goes.')}
          ${ui.picker({ id: 'tone-mode', change: 'setToneMode', value: t.mode, options: [
            { value: 'page', label: 'Tone for: each page’s color' }, { value: 'gray', label: 'Tone for: Black and white' }, { value: 'cmyk', label: 'Tone for: Color (CMYK)' }] })}
          ${ui.button({ label: 'Tone Ticked Photos', action: 'autoTone', variant: 'secondary', disabled: busy || !n })}
        </div>`,
      })}`;
  }

  function row(p, t, d, busy) {
    const color = d.photoColor(p);
    return html`<div class="row row--story">
      <sp-checkbox size="s" data-change="pickPhoto" data-arg="${p.id}"${t.picked.includes(p.id) ? html` checked` : ''}${busy ? html` disabled` : ''}></sp-checkbox>
      <span class="cell-main">
        <span class="row-title">${d.photoTitle(p)}</span>
        <span class="row-meta">${[p.folio, color === true ? 'Color page' : color === false ? 'Black-and-white page' : '', /^mug/i.test(p.label) ? 'Mugshot' : '', p.linkName].filter(Boolean).join(' · ')}</span>
      </span>
      <span class="cell-state">
        ${p.done ? ui.light('Toned', 'positive') : p.key ? ui.light('Out', 'notice', 'Exported for toning') : ''}
      </span>
    </div>`;
  }

  return { render };
}

module.exports = { createToningView };
