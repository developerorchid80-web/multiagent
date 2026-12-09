"use client";

import { useState } from "react";
import { ShoppingCart } from "lucide-react";
import type { ActionState } from "../actions";
import { ActionForm } from "../_components/ActionForm";
import { buyPackage } from "./package-actions";

const newRid = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Date.now()));

/** Buy a package with the wallet balance (the server re-reads the price and the seller). */
export function BuyPackageForm({ packages }: { packages: { id: string; label: string }[] }) {
  const [rid, setRid] = useState(newRid);
  const submit = async (prev: ActionState, fd: FormData): Promise<ActionState> => {
    const res = await buyPackage(prev, fd);
    if (res?.ok) setRid(newRid());
    return res;
  };
  return (
    <ActionForm action={submit} submit="Buy with wallet" pendingText="Buying…" resetOnOk icon={<ShoppingCart size={16} />}>
      <input type="hidden" name="requestId" value={rid} />
      <select name="packageId" className="input" aria-label="Package">{packages.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</select>
      <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" name="autoRenew" /> Renew automatically from the wallet when it expires</label>
    </ActionForm>
  );
}
