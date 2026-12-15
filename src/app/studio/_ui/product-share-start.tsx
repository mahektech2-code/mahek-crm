"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, Card, Field, Input, cx } from "@/components/ui/primitives";
import { createProductShare, searchShareProducts, shareSources, type ShareProductRow, type ShareSource } from "@/lib/actions/studio-forward";

/* ---------------------------------------------------------------------------
 * PRODUCT SHARING — step one: WHICH product, and WHICH picture. The picture is
 * uploaded from the computer, or taken from one of My posters or a picture
 * uploaded before. Who it goes to is chosen on the next screen, exactly as for
 * a forward. Nothing is sent here.
 * ------------------------------------------------------------------------- */

type Picture = { kind: "file"; file: File; preview: string } | { kind: "source"; source: ShareSource };
const SOURCE_TABS = [
  { id: "file", label: "Upload from computer" },
  { id: "poster", label: "My posters" },
  { id: "upload", label: "Uploaded before" },
] as const;

export function ProductShareStart({ template }: { template: string | null }) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [found, setFound] = useState<ShareProductRow[]>([]);
  const [searching, setSearching] = useState(false);
  const [product, setProduct] = useState<ShareProductRow | null>(null);
  const [tab, setTab] = useState<(typeof SOURCE_TABS)[number]["id"]>("file");
  const [sources, setSources] = useState<{ posters: ShareSource[]; uploads: ShareSource[] } | null>(null);
  const [picture, setPicture] = useState<Picture | null>(null);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!q.trim()) return;
    const t = setTimeout(async () => {
      setSearching(true);
      const res = await searchShareProducts(q);
      setSearching(false);
      setFound(res.ok ? res.data.rows : []);
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    let live = true;
    void shareSources().then((res) => {
      if (live && res.ok) setSources(res.data);
    });
    return () => {
      live = false;
    };
  }, []);

  function choose(p: ShareProductRow) {
    setProduct(p);
    if (!title.trim()) setTitle(p.name);
  }

  function pickFile(file: File | null) {
    if (picture?.kind === "file") URL.revokeObjectURL(picture.preview);
    setPicture(file ? { kind: "file", file, preview: URL.createObjectURL(file) } : null);
  }

  async function next() {
    if (!product) return setError("Choose the product to share.");
    if (!picture) return setError("Choose the picture that goes with it.");
    setBusy(true);
    setError(null);
    try {
      let id: string | null = null;
      if (picture.kind === "file") {
        const form = new FormData();
        form.set("title", title || product.name);
        form.set("file", picture.file);
        form.set("kind", "product_share");
        form.set("productId", product.id);
        const res = await fetch("/api/studio/forwards/upload", { method: "POST", body: form });
        const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; data?: { id: string } };
        if (!res.ok || !j.ok || !j.data) return setError(j.error ?? "The upload did not finish. Try again.");
        id = j.data.id;
      } else {
        const res = await createProductShare({ productId: product.id, title: title || product.name, source: { type: picture.source.type, id: picture.source.id } });
        if (!res.ok) return setError(res.error);
        id = res.data.id;
      }
      router.push(`/studio/forward/${id}`);
    } catch {
      setError("The server could not be reached. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  const list = tab === "poster" ? sources?.posters : tab === "upload" ? sources?.uploads : null;
  const shown = picture?.kind === "file" ? picture.preview : picture?.kind === "source" ? picture.source.imageUrl : null;

  return (
    <Card className="p-4" data-testid="product-share-start">
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-4">
          <div>
            <div className="mb-1 text-sm font-semibold text-ink">1. Product</div>
            {product ? (
              <div className="flex items-center gap-3 rounded-control border border-brand bg-brand-soft px-3 py-2" data-testid="chosen-product">
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-ink">{product.name}</span>
                  <span className="block truncate text-[12.5px] text-muted">{product.sku}</span>
                </span>
                <Button size="sm" variant="ghost" onClick={() => setProduct(null)}>
                  Change
                </Button>
              </div>
            ) : (
              <>
                <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search the catalogue — PU Thinner, M5x4…" aria-label="Search products" />
                {q.trim() ? (
                  <ul className="mt-1 max-h-[34vh] divide-y divide-divider overflow-y-auto rounded-control border border-line" data-testid="product-results">
                    {found.map((p) => (
                      <li key={p.id}>
                        <button type="button" onClick={() => choose(p)} className="block w-full px-3 py-2 text-left hover:bg-surface-2">
                          <span className="block text-sm font-medium text-ink">{p.sku}</span>
                          <span className="block text-[12.5px] text-muted">{[p.subtitle, `shared as “${p.name}”`].filter(Boolean).join(" · ")}</span>
                        </button>
                      </li>
                    ))}
                    {!found.length ? <li className="px-3 py-2 text-[13px] text-muted">{searching ? "Searching…" : "No product matches that. Try another spelling."}</li> : null}
                  </ul>
                ) : null}
              </>
            )}
          </div>

          <div>
            <div className="mb-1 text-sm font-semibold text-ink">2. Picture</div>
            <div className="mb-2 flex flex-wrap gap-2" role="tablist">
              {SOURCE_TABS.map((t) => (
                <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)} className={cx("rounded-full border px-3 py-1 text-sm", tab === t.id ? "border-brand bg-brand-soft text-brand" : "border-line text-muted")}>
                  {t.label}
                </button>
              ))}
            </div>
            {tab === "file" ? (
              <Field label="Product image or poster" hint="JPG, JPEG, PNG or WebP, up to 10 MB. It is sent as it is, in the template's picture.">
                <input type="file" accept="image/png,image/jpeg,image/webp" onChange={(e) => pickFile(e.target.files?.[0] ?? null)} className="block text-sm" />
              </Field>
            ) : !sources ? (
              <p className="text-[13px] text-muted">Loading…</p>
            ) : !list?.length ? (
              <p className="text-[13px] text-muted">{tab === "poster" ? "You have not made a poster yet." : "Nothing uploaded before."}</p>
            ) : (
              <div className="grid max-h-[40vh] grid-cols-3 gap-2 overflow-y-auto" data-testid={`source-${tab}`}>
                {list.map((s) => {
                  const on = picture?.kind === "source" && picture.source.type === s.type && picture.source.id === s.id;
                  return (
                    <button key={`${s.type}-${s.id}`} type="button" onClick={() => setPicture({ kind: "source", source: s })} className={cx("overflow-hidden rounded-control border text-left", on ? "border-brand ring-2 ring-brand" : "border-line")} aria-pressed={on}>
                      {/* eslint-disable-next-line @next/next/no-img-element -- a Studio picture, served by our own route */}
                      <img src={s.imageUrl} alt={s.title} loading="lazy" className="aspect-square w-full bg-surface-2 object-contain" />
                      <span className="block truncate px-1.5 py-1 text-[12px] text-muted">{s.title}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <Field label="3. Name for this share" hint="Only you see it, on your list of shares.">
            <Input value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} placeholder={product?.name ?? "PU Thinner launch"} />
          </Field>
        </div>

        <div className="flex flex-col gap-3">
          <div className="text-sm font-semibold text-ink">What each customer gets</div>
          <div className="rounded-control border border-line bg-surface-2 p-3" data-testid="template-preview">
            {shown ? (
              /* eslint-disable-next-line @next/next/no-img-element -- the chosen picture */
              <img src={shown} alt="Chosen picture" className="mx-auto mb-2 block max-h-[34vh] w-auto rounded-control" />
            ) : (
              <div className="mb-2 flex aspect-video items-center justify-center rounded-control border border-dashed border-line text-[13px] text-muted">The picture goes here</div>
            )}
            <div className="flex flex-wrap items-center gap-1.5 text-[13px]">
              <Badge tone="brand">{template ?? "No template set"}</Badge>
              <span className="text-muted">approved WhatsApp template · fixed text</span>
            </div>
            <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px]">
              <dt className="font-mono text-muted">{"{{1}}"}</dt>
              <dd className="text-ink">Each customer&apos;s name, from their record</dd>
              <dt className="font-mono text-muted">{"{{2}}"}</dt>
              <dd className="font-medium text-ink" data-testid="product-value">
                {product?.name ?? "— choose a product —"}
              </dd>
            </dl>
          </div>
          <p className="text-[12.5px] text-muted">The wording is the template Meta approved and cannot be edited here; only the two values change for each person.</p>
          {error ? <p className="text-sm text-danger">{error}</p> : null}
          <Button variant="primary" onClick={() => void next()} disabled={busy || !product || !picture || !template}>
            {busy ? "Preparing…" : "Next: choose customers"}
          </Button>
        </div>
      </div>
    </Card>
  );
}
