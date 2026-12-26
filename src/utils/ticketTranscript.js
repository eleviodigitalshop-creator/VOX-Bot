const { AttachmentBuilder } = require('discord.js');

const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));

async function buildTranscriptAttachment(channel, meta) {
  const fetched = await channel.messages.fetch({ limit: 100 });
  const msgs = [...fetched.values()].reverse();

  const ticketNum = String(meta.ticketNumber || '0000').padStart(4, '0');
  const rows = msgs.map((m) => {
    const avatar = m.author.displayAvatarURL({ extension: 'png', size: 64 });
    const botBadge = m.author.bot ? '<span class="bot">BOT</span>' : '';
    const files = [...m.attachments.values()]
      .map((a) => `<div class="att"><a href="${esc(a.url)}">${esc(a.name)}</a></div>`)
      .join('');
    return `
      <div class="msg">
        <img class="av" src="${esc(avatar)}" alt="" />
        <div class="body">
          <div class="head"><span class="author">${esc(m.author.username)}</span>${botBadge}<span class="time">${esc(m.createdAt.toISOString())}</span></div>
          <div class="text">${esc(m.content || '')}</div>
          ${files}
        </div>
      </div>`;
  }).join('');

  const html = `<!DOCTYPE html>
<html lang="ro"><head><meta charset="UTF-8"><title>Transcript #${esc(ticketNum)}</title>
<style>
  body{margin:0;background:#1e1f22;color:#dbdee1;font-family:system-ui,sans-serif;display:flex;min-height:100vh}
  aside{width:260px;background:#2b2d31;padding:20px;border-right:1px solid #111214}
  aside div{margin-bottom:10px;font-size:14px} aside b{color:#fff;display:block;font-size:12px;opacity:.7}
  main{flex:1;padding:20px;overflow:auto}
  .msg{display:flex;gap:12px;margin-bottom:14px}
  .av{width:38px;height:38px;border-radius:50%;object-fit:cover}
  .author{font-weight:600;color:#fff;margin-right:6px}
  .bot{background:#5865f2;color:#fff;font-size:10px;padding:1px 5px;border-radius:3px;margin-right:6px}
  .time{font-size:11px;color:#949ba4}
  .text{white-space:pre-wrap;margin-top:2px}
  .att a{color:#00a8fc;font-size:13px}
</style></head><body>
  <aside>
    <div><b>Server</b>${esc(meta.guildName || 'VOX')}</div>
    <div><b>Ticket</b>#${esc(ticketNum)}</div>
    <div><b>Deschis de</b>${esc(meta.openedBy || 'Necunoscut')}</div>
    <div><b>Categorie</b>${esc(meta.category || 'general')}</div>
    <div><b>Motiv</b>${esc(meta.reason || 'Nespecificat')}</div>
    <div><b>Status</b>${esc(meta.status || 'closed')}</div>
    <div><b>Mesaje</b>${msgs.length}</div>
  </aside>
  <main>${rows || '<p>Fără mesaje.</p>'}</main>
</body></html>`;

  const buf = Buffer.from(html, 'utf8');
  if (!buf.length) throw new Error('Transcript gol');
  return new AttachmentBuilder(buf, { name: `transcript-ticket-${ticketNum}.html` });
}

module.exports = { buildTranscriptAttachment };
