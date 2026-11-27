// Settings → Backup: download every setting as a file, and restore chosen parts from one.
import { useRef, useState } from "react";
import { Btn, Modal, closeModal, openModal } from "../../components/ui.jsx";
import { api } from "../../lib/api.js";
import { fmtTime } from "../../lib/format.js";
import { get } from "../../lib/store.js";
import { toast } from "../../lib/toast.js";

function RestoreDialog({ data }) {
  const parts = get().S.meta.restoreSections;
  const all = Object.keys(parts);
  // Nothing is ticked at first: a ticked part replaces what the bot has now, so restoring each part is a choice
  const [ticked, setTicked] = useState([]);
  const when = data.exportedAt ? fmtTime(Date.parse(data.exportedAt)) : "an unknown date";
  const go = async () => {
    if (!ticked.length) throw new Error("Tick at least one part");
    await api("/api/import", { data, sections: all.filter((k) => ticked.includes(k)) });
    closeModal();
    toast("Restored. Reloading…");
    setTimeout(() => location.reload(), 900);
  };
  return (
    <Modal
      title="Restore from backup"
      footer={
        <>
          <button className="btn" value="close">
            Cancel
          </button>
          <Btn className="btn pri danger" disabled={!ticked.length} onClick={go}>
            Restore
          </Btn>
        </>
      }
    >
      <p style={{ margin: "0 0 12px" }}>
        Backup from {when}. Tick the parts to restore. Each ticked part <b>replaces</b> what this bot has now; unticked parts stay as they are.
      </p>
      <button type="button" className="btn sm" onClick={() => setTicked(ticked.length === all.length ? [] : all)}>
        {ticked.length === all.length ? "Untick all" : "Tick all"}
      </button>
      <div className="checks" id="impParts" style={{ gridTemplateColumns: "1fr" }}>
        {Object.entries(parts).map(([k, label]) => (
          <label className="chk" key={k}>
            <input
              type="checkbox"
              value={k}
              checked={ticked.includes(k)}
              onChange={(e) => setTicked(e.target.checked ? [...ticked, k] : ticked.filter((x) => x !== k))}
            />{" "}
            {label}
          </label>
        ))}
      </div>
      <p className="note">
        Setting up a bot for another product? Tick everything except "Product and knowledge sources" and "Snippets" to bring over only how the bot behaves.
        Download a backup of the current setup first.
      </p>
    </Modal>
  );
}

async function restoreFrom(file) {
  if (!file) return;
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    toast("Couldn't read that file. Choose a .json file from the Download backup button.", { err: true });
    return;
  }
  openModal(<RestoreDialog data={data} />);
}

export function Backup() {
  const file = useRef(null);
  return (
    <section className="sec">
      <h2>Backup</h2>
      <div className="form">
        <div className="fr">
          <div className="lb">
            All bot settings
            <small>
              Snippets, guidance, writing style, escalation, tags, settings and the list of articles that are off. When restoring you choose which parts to
              bring back, so one bot's setup can start another product's bot.
            </small>
          </div>
          <div className="toolbar" style={{ margin: 0 }}>
            <a className="btn" href="/api/export" download>
              Download backup
            </a>
            <button type="button" className="btn" onClick={() => file.current.click()}>
              Restore from file
            </button>
            <input
              type="file"
              id="impf"
              accept="application/json,.json"
              hidden
              ref={file}
              onChange={(e) => {
                const f = e.target.files[0];
                e.target.value = ""; // the same file can be chosen again
                restoreFrom(f);
              }}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
