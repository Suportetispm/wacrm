"use client";

import { useState, useEffect, useCallback } from "react";
import { useTranslations } from "next-intl";
import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { toast } from "sonner";
import { Loader2, Search, UserPlus, AlertTriangle } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import {
  createContact,
  createSubmitLock,
  WRITE_ERROR_MESSAGE_KEY,
  findPhoneDuplicate,
  type PhoneDuplicate,
} from "@/lib/contacts/create-contact";
import { parsePhoneInput, PHONE_ERROR_MESSAGE_KEY } from "@/lib/contacts/phone-input";
import {
  CONVERSATION_SELECT,
  normalizeConversation,
  findOrCreateConversationForContact,
} from "@/lib/inbox/conversations";
import type { Conversation, Contact } from "@/types";

interface NewConversationModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (conversation: Conversation) => void;
}

type Mode = "existing" | "new";

export function NewConversationModal({
  open,
  onOpenChange,
  onCreated,
}: NewConversationModalProps) {
  const t = useTranslations("Inbox.newConversation");
  const tForm = useTranslations("Contacts.form");
  const supabase = createClient();
  const { accountId, user } = useAuth();

  const [mode, setMode] = useState<Mode>("existing");
  const [submitting, setSubmitting] = useState(false);

  // Existing-contact search
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<Contact[]>([]);
  const [searching, setSearching] = useState(false);
  const [selectedContact, setSelectedContact] = useState<Contact | null>(null);

  // New-contact form
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [dupMatch, setDupMatch] = useState<PhoneDuplicate | null>(null);
  const [runExclusive] = useState(createSubmitLock);
  const parsedPhone = parsePhoneInput(phone);

  // Reset on open/close so a stale search/selection doesn't leak into
  // the next time the agent opens this modal.
  useEffect(() => {
    if (!open) return;
    setMode("existing");
    setSearch("");
    setResults([]);
    setSelectedContact(null);
    setName("");
    setPhone("");
    setDupMatch(null);
  }, [open]);

  // Live contact search — small accounts, cheap enough to query on every
  // keystroke rather than add a debounce dependency. Strips `,()` before
  // building the `.or()` filter string since those are PostgREST
  // filter-grammar special characters, not meaningful in a name/phone
  // query.
  useEffect(() => {
    if (!open || mode !== "existing" || !accountId) return;
    const q = search.trim().replace(/[,()]/g, "");
    if (!q) {
      setResults([]);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(async () => {
      const { data } = await supabase
        .from("contacts")
        .select("*")
        .eq("account_id", accountId)
        .or(`name.ilike.%${q}%,phone.ilike.%${q}%`)
        .order("name")
        .limit(20);
      if (!cancelled) {
        setResults((data as Contact[]) ?? []);
        setSearching(false);
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, mode, search, accountId, supabase]);

  const checkNewContactDuplicate = useCallback(async () => {
    if (!accountId) return;
    const parsed = parsePhoneInput(phone);
    if (!parsed.ok) {
      setDupMatch(null);
      return;
    }
    // Aviso antecipado; a verificação que vale é refeita ao salvar.
    setDupMatch(
      await findPhoneDuplicate(supabase, accountId, parsed.digits).catch(() => null),
    );
  }, [accountId, phone, supabase]);

  const openConversationForContact = useCallback(
    async (contactId: string) => {
      if (!accountId || !user) return;
      const result = await findOrCreateConversationForContact(
        supabase,
        accountId,
        user.id,
        contactId,
      );
      if (!result) {
        toast.error(t("openConversationFailed"));
        return;
      }
      const { data, error } = await supabase
        .from("conversations")
        .select(CONVERSATION_SELECT)
        .eq("id", result.id)
        .maybeSingle();
      if (error || !data) {
        toast.error(t("conversationCreatedLoadFailed"));
        return;
      }
      onCreated(normalizeConversation(data));
      onOpenChange(false);
    },
    [accountId, user, supabase, onCreated, onOpenChange, t],
  );

  const handleSubmitExisting = useCallback(async () => {
    if (!selectedContact || submitting) return;
    setSubmitting(true);
    try {
      await openConversationForContact(selectedContact.id);
    } finally {
      setSubmitting(false);
    }
  }, [selectedContact, submitting, openConversationForContact]);

  const saveNew = async () => {
    if (!accountId || !user) return;

    const parsed = parsePhoneInput(phone);
    if (!parsed.ok) {
      toast.error(tForm(PHONE_ERROR_MESSAGE_KEY[parsed.error]));
      return;
    }

    setSubmitting(true);
    try {
      const result = await createContact(supabase, {
        accountId,
        userId: user.id,
        phone: parsed,
        name,
      });
      if (result.status === "created") {
        await openConversationForContact(result.id);
      } else if (result.status === "duplicate" && result.duplicate?.ambiguous) {
        setDupMatch(result.duplicate);
        toast.error(tForm("toastAmbiguous"));
      } else if (result.status === "duplicate" && result.duplicate) {
        // O número (mesmo DDD) já tem contato: abre a conversa dele.
        await openConversationForContact(result.duplicate.contact.id);
      } else if (result.status === "check_failed") {
        toast.error(tForm("toastCheckFailed"));
      } else if (result.status === "write_failed" && result.reason !== "failed") {
        toast.error(tForm(WRITE_ERROR_MESSAGE_KEY[result.reason]));
      } else {
        toast.error(t("createContactFailed"));
      }
    } catch (err) {
      console.error("[inbox] new contact conversation failed:", err);
      toast.error(t("openConversationFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitNew = () => void runExclusive(saveNew);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="bg-popover border-border text-popover-foreground sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">{t("title")}</DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {t("description")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex gap-1 rounded-md bg-muted p-1">
          <button
            type="button"
            onClick={() => setMode("existing")}
            className={cn(
              "flex-1 rounded px-2 py-1.5 text-sm transition-colors",
              mode === "existing"
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {t("tabExisting")}
          </button>
          <button
            type="button"
            onClick={() => setMode("new")}
            className={cn(
              "flex-1 rounded px-2 py-1.5 text-sm transition-colors",
              mode === "new"
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {t("tabNew")}
          </button>
        </div>

        {mode === "existing" ? (
          <div className="space-y-3">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setSelectedContact(null);
                }}
                placeholder={t("searchPlaceholder")}
                className="bg-muted border-border pl-9 text-foreground placeholder:text-muted-foreground"
              />
            </div>

            <div className="max-h-64 space-y-1 overflow-y-auto">
              {searching ? (
                <div className="flex items-center justify-center py-6">
                  <Loader2 className="size-4 animate-spin text-muted-foreground" />
                </div>
              ) : results.length === 0 ? (
                <p className="py-6 text-center text-xs text-muted-foreground">
                  {search.trim()
                    ? t("noResults")
                    : t("typeToSearch")}
                </p>
              ) : (
                results.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setSelectedContact(c)}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-sm transition-colors",
                      selectedContact?.id === c.id
                        ? "bg-primary/10 text-foreground ring-1 ring-primary/40"
                        : "text-foreground hover:bg-muted",
                    )}
                  >
                    <span className="truncate font-medium">{c.name || c.phone}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{c.phone}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2">
              <Label className="text-muted-foreground">{t("nameLabel")}</Label>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("namePlaceholder")}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
              />
            </div>
            <div className="space-y-2">
              <Label className="text-muted-foreground">
                {t("phoneLabel")} <span className="text-red-400">*</span>
              </Label>
              <Input
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value);
                  if (dupMatch) setDupMatch(null);
                }}
                onBlur={checkNewContactDuplicate}
                placeholder={t("phonePlaceholder")}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
              />
              {dupMatch ? (
                <div
                  className={cn(
                    "flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs",
                    dupMatch.exact
                      ? "border-primary/40 bg-primary/10 text-primary"
                      : "border-amber-500/40 bg-amber-500/10 text-amber-300",
                  )}
                >
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  <span>
                    {dupMatch.exact
                      ? t("duplicateExact", {
                          name: dupMatch.contact.name || dupMatch.contact.phone,
                        })
                      : t("duplicateSimilar")}
                  </span>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {parsedPhone.ok
                    ? tForm("phonePreview", { phone: parsedPhone.display })
                    : t("phoneFormatHint")}
                </p>
              )}
            </div>
          </div>
        )}

        <DialogFooter className="bg-popover border-border">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            className="border-border text-muted-foreground hover:bg-muted"
          >
            {t("cancel")}
          </Button>
          <Button
            type="button"
            disabled={
              submitting ||
              (mode === "existing" ? !selectedContact : !phone.trim())
            }
            onClick={mode === "existing" ? handleSubmitExisting : handleSubmitNew}
            className="bg-primary hover:bg-primary/90 text-primary-foreground"
          >
            {submitting && <Loader2 className="mr-1 size-4 animate-spin" />}
            <UserPlus className="mr-1 size-4" />
            {t("start")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
