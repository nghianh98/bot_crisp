// Change log page: who changed what in the admin.
import { useEffect, useState } from "react";
import { Header } from "../../components/ui.jsx";
import { api } from "../../lib/api.js";
import { fmtTime } from "../../lib/format.js";
import { setS, useStore } from "../../lib/store.js";
import { fail } from "../../lib/toast.js";

export function Changelog() {
  const { S } = useStore();
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let live = true;
    api("/api/state")
      .then((r) => {
        if (!live) return;
        setS({ changelog: r.changelog });
        setLoaded(true);
      })
      .catch(fail);
    return () => {
      live = false;
    };
  }, []);
  if (!loaded) {
    return (
      <>
        <Header title="Change log" />
        <p className="loading">Loading…</p>
      </>
    );
  }
  return (
    <>
      <Header title="Change log" desc="Who changed what in the admin, newest first. Names come from the Your name field at sign-in." />
      <section className="sec">
        {S.changelog.length ? (
          <table className="tbl">
            <thead>
              <tr>
                <th style={{ width: 120 }}>Time</th>
                <th style={{ width: 140 }}>Changed by</th>
                <th>Change</th>
              </tr>
            </thead>
            <tbody>
              {S.changelog.map((c, i) => (
                <tr key={i}>
                  <td className="num" style={{ textAlign: "left" }}>
                    {fmtTime(c.t)}
                  </td>
                  <td>{c.who}</td>
                  <td>{c.what}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="rows">
            <div className="empty">No changes yet.</div>
          </div>
        )}
      </section>
    </>
  );
}
