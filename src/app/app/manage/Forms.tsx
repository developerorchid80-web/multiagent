"use client";

import { useState } from "react";
import { Ban, CirclePlay, PackagePlus, Plus, Save, Trash2, UserPlus, WalletCards } from "lucide-react";
import { ActionForm } from "../_components/ActionForm";
import {
  adjustManagedBalance, archivePackage, assignManagedPackage, cancelManagedPackage, createSubMerchant, deleteManagedOrg,
  saveManagedOrg, savePackage, setManagedOrgActive,
} from "./actions";

const Field = ({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) => (
  <label className="block">
    <span className="text-sm font-semibold">{label}</span>
    {children}
    {hint && <span className="mt-1 block text-xs text-muted">{hint}</span>}
  </label>
);

/** A one-time id per form render: the server applies a money change once even if the form is sent twice. */
function RequestId() {
  const [id] = useState(() => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`));
  return <input type="hidden" name="requestId" value={id} />;
}

const rupees = (paise: number | null | undefined) => (paise === null || paise === undefined ? "" : String(paise / 100));

export function CreateSubMerchantForm({ merchant = false }: { merchant?: boolean }) {
  return (
    <ActionForm action={createSubMerchant} submit={merchant ? "Create merchant" : "Create sub-merchant"} pendingText="Creating…" resetOnOk icon={<UserPlus size={16} />}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Business name"><input name="company" required maxLength={120} className="input mt-1.5" placeholder="Sharma Realty" /></Field>
        <Field label="Owner name"><input name="name" required maxLength={120} className="input mt-1.5" placeholder="Priya Sharma" /></Field>
        <Field label="Owner e-mail (sign-in)"><input name="email" type="email" required maxLength={160} className="input mt-1.5" autoComplete="off" /></Field>
        <Field label="First password" hint="Share it privately; they can change it under My account."><input name="password" type="password" required minLength={8} className="input mt-1.5" autoComplete="new-password" /></Field>
        <Field label="Price per minute (₹)" hint="Empty = your default price for sub-merchants."><input name="rate" inputMode="decimal" className="input mt-1.5" placeholder="5" /></Field>
        <Field label="Billing">
          <select name="billingMode" className="input mt-1.5" defaultValue="per_minute">
            <option value="per_minute">Per minute (from the wallet)</option>
            <option value="package">Packages (minutes bundles)</option>
          </select>
        </Field>
        <Field label="Opening balance (₹, optional)"><input name="openingBalance" inputMode="decimal" className="input mt-1.5" placeholder="0" /></Field>
      </div>
    </ActionForm>
  );
}

export function OrgDetailsForm({ org, superAdmin }: {
  org: { id: number; name: string; kind: string; billingMode: string; packageOverage: boolean; ratePaisePerMin: number | null; childRatePaisePerMin: number | null; creditLimitPaise: number; maxConcurrentCalls: number | null; billingNotes: string | null };
  superAdmin: boolean;
}) {
  return (
    <ActionForm action={saveManagedOrg} submit="Save" icon={<Save size={16} />}>
      <input type="hidden" name="orgId" value={org.id} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Name"><input name="name" defaultValue={org.name} required maxLength={120} className="input mt-1.5" /></Field>
        <Field label="Billing model">
          <select name="billingMode" defaultValue={org.billingMode} className="input mt-1.5">
            <option value="per_minute">Per minute (wallet)</option>
            <option value="package">Package minutes</option>
          </select>
        </Field>
        <Field label="Price per minute (₹)" hint="Empty = the default price."><input name="rate" defaultValue={rupees(org.ratePaisePerMin)} inputMode="decimal" className="input mt-1.5" /></Field>
        <Field label="Max calls at the same time" hint="Empty = no extra limit."><input name="maxConcurrentCalls" defaultValue={org.maxConcurrentCalls ?? ""} inputMode="numeric" className="input mt-1.5" /></Field>
        {superAdmin && <Field label="Credit limit (₹)" hint="How far below zero it may go. 0 = strictly prepaid."><input name="creditLimit" defaultValue={rupees(org.creditLimitPaise)} inputMode="decimal" className="input mt-1.5" /></Field>}
        {superAdmin && org.kind === "merchant" && <Field label="Default price for its sub-merchants (₹/min)" hint="Empty = platform default."><input name="childRate" defaultValue={rupees(org.childRatePaisePerMin)} inputMode="decimal" className="input mt-1.5" /></Field>}
      </div>
      <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" name="packageOverage" defaultChecked={org.packageOverage} /> In package mode, bill the wallet when package minutes run out (overage)</label>
      <Field label="Billing notes (internal)"><textarea name="billingNotes" defaultValue={org.billingNotes ?? ""} maxLength={2000} rows={2} className="input mt-1.5" /></Field>
    </ActionForm>
  );
}

export function StatusForm({ orgId, active }: { orgId: number; active: boolean }) {
  return (
    <ActionForm action={setManagedOrgActive} inline submit={active ? "Suspend" : "Activate"} variant={active ? "btn-danger" : ""} icon={active ? <Ban size={15} /> : <CirclePlay size={15} />}>
      <input type="hidden" name="orgId" value={orgId} />
      <input type="hidden" name="active" value={active ? "false" : "true"} />
    </ActionForm>
  );
}

export function DeleteOrgForm({ orgId, name }: { orgId: number; name: string }) {
  return (
    <ActionForm action={deleteManagedOrg} submit="Delete permanently" variant="btn-danger" icon={<Trash2 size={15} />}>
      <input type="hidden" name="orgId" value={orgId} />
      <Field label={`Type "${name}" to confirm`} hint="Deletes the workspace with all its calls, contacts and ledger. Cannot be undone."><input name="confirm" className="input mt-1.5" autoComplete="off" /></Field>
    </ActionForm>
  );
}

export function BalanceForm({ orgId }: { orgId: number }) {
  return (
    <ActionForm action={adjustManagedBalance} submit="Apply" pendingText="Applying…" resetOnOk icon={<WalletCards size={16} />}>
      <input type="hidden" name="orgId" value={orgId} />
      <RequestId />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Field label="Action">
          <select name="direction" className="input mt-1.5" defaultValue="add">
            <option value="add">Add money</option>
            <option value="deduct">Deduct money</option>
          </select>
        </Field>
        <Field label="Type">
          <select name="kind" className="input mt-1.5" defaultValue="adjustment">
            <option value="adjustment">Adjustment</option>
            <option value="recharge">Payment received</option>
            <option value="promo">Promotional credit</option>
            <option value="refund">Refund</option>
          </select>
        </Field>
        <Field label="Amount (₹)"><input name="amount" required inputMode="decimal" className="input mt-1.5" placeholder="1000" /></Field>
      </div>
      <Field label="Reason (saved in the ledger)"><input name="reason" required minLength={3} maxLength={300} className="input mt-1.5" placeholder="Paid by UPI on 9 Dec" /></Field>
    </ActionForm>
  );
}

export function AssignPackageForm({ orgId, packages }: { orgId: number; packages: { id: string; label: string }[] }) {
  if (!packages.length) return <p className="text-sm text-muted">No packages yet. Create one under Packages first.</p>;
  return (
    <ActionForm action={assignManagedPackage} submit="Assign package" pendingText="Assigning…" resetOnOk icon={<PackagePlus size={16} />}>
      <input type="hidden" name="orgId" value={orgId} />
      <RequestId />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Package">
          <select name="packageId" className="input mt-1.5">{packages.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</select>
        </Field>
        <Field label="Paid">
          <select name="paidFrom" className="input mt-1.5" defaultValue="manual">
            <option value="manual">Paid outside the app (record only)</option>
            <option value="wallet">Take the price from their wallet</option>
            <option value="promo">Free (promotional)</option>
          </select>
        </Field>
      </div>
      <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" name="autoRenew" /> Renew automatically from the wallet when it expires</label>
    </ActionForm>
  );
}

export function CancelPackageButton({ orgId, assignmentId }: { orgId: number; assignmentId: string }) {
  return (
    <ActionForm action={cancelManagedPackage} inline submit="Cancel" variant="btn-ghost">
      <input type="hidden" name="orgId" value={orgId} />
      <input type="hidden" name="assignmentId" value={assignmentId} />
    </ActionForm>
  );
}

export function PackageForm({ pkg }: { pkg?: { id: string; name: string; description: string | null; minutes: number; pricePaise: number; validityDays: number; active: boolean } }) {
  return (
    <ActionForm action={savePackage} submit={pkg ? "Save" : "Create package"} resetOnOk={!pkg} icon={pkg ? <Save size={15} /> : <Plus size={16} />}>
      {pkg && <input type="hidden" name="id" value={pkg.id} />}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Field label="Name"><input name="name" defaultValue={pkg?.name} required maxLength={80} className="input mt-1.5" placeholder="Starter" /></Field>
        <Field label="Minutes"><input name="minutes" defaultValue={pkg?.minutes} required inputMode="numeric" className="input mt-1.5" placeholder="1000" /></Field>
        <Field label="Price (₹)"><input name="price" defaultValue={pkg ? pkg.pricePaise / 100 : undefined} required inputMode="decimal" className="input mt-1.5" placeholder="3000" /></Field>
        <Field label="Valid for (days)"><input name="validityDays" defaultValue={pkg?.validityDays ?? 30} required inputMode="numeric" className="input mt-1.5" /></Field>
      </div>
      <Field label="Description (optional)"><input name="description" defaultValue={pkg?.description ?? ""} maxLength={300} className="input mt-1.5" /></Field>
      <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={pkg?.active ?? true} /> On sale</label>
    </ActionForm>
  );
}

export function ArchivePackageButton({ id }: { id: string }) {
  return (
    <ActionForm action={archivePackage} inline submit="Delete" variant="btn-ghost" icon={<Trash2 size={14} />}>
      <input type="hidden" name="id" value={id} />
    </ActionForm>
  );
}
