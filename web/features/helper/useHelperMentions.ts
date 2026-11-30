import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { MAX_HELPER_REFERENCES, type HelperContextReference } from '../../../core/helper.js';
import { api } from '../../api.js';
import { helperReferenceLabel } from '../../HelperMentionMenu.js';
import {
  applyMentionReplacement,
  findMentionTrigger,
  type MentionTrigger,
} from '../../helper-mentions.js';
import { queryKeys } from '../../lib/query-client.js';

export function useHelperMentions({
  open,
  scopeKey,
  conversationId,
  draft,
  input,
  editDraft,
  onAddReference,
}: {
  open: boolean;
  scopeKey: string;
  conversationId: string | null;
  draft: string;
  input: RefObject<HTMLTextAreaElement | null>;
  editDraft: (text: string) => void;
  onAddReference: (ref: HelperContextReference, maxRefs: number) => void;
}) {
  const [trigger, setTrigger] = useState<MentionTrigger | null>(null);
  const [index, setIndex] = useState(0);
  const dismissed = useRef<string | null>(null);
  const mentionOpen = Boolean(trigger && conversationId);
  const query = trigger ? trigger.query : null;
  const activeConversationId = open && conversationId ? conversationId : null;
  const [debouncedQuery, setDebouncedQuery] = useState<string | null>(null);

  useEffect(() => {
    void scopeKey;
    void open;
    setTrigger(null);
    setDebouncedQuery(null);
    setIndex(0);
    dismissed.current = null;
  }, [scopeKey, open]);

  useEffect(() => {
    if (query === null || !activeConversationId) {
      setDebouncedQuery(null);
      return;
    }
    setIndex(0);
    const timer = setTimeout(() => setDebouncedQuery(query), 80);
    return () => clearTimeout(timer);
  }, [activeConversationId, query]);

  const refsQuery = useQuery<HelperContextReference[]>({
    queryKey: queryKeys.helperReferences(activeConversationId ?? '', debouncedQuery ?? ''),
    queryFn: ({ signal }) =>
      api<HelperContextReference[]>(
        `/helper/conversations/${encodeURIComponent(activeConversationId!)}/references?q=${encodeURIComponent(debouncedQuery!)}`,
        undefined,
        'GET',
        signal
      ),
    enabled: Boolean(activeConversationId && debouncedQuery !== null),
    retry: 0,
  });

  const items = query !== null && activeConversationId ? (refsQuery.data ?? []) : [];
  const loading =
    query !== null &&
    Boolean(activeConversationId) &&
    (debouncedQuery !== query || refsQuery.isFetching);

  useEffect(() => {
    if (refsQuery.data) setIndex(0);
  }, [refsQuery.data]);

  const syncTrigger = (value: string, cursor: number | null | undefined) => {
    if (cursor == null || !conversationId) {
      setTrigger(null);
      return;
    }
    const found = findMentionTrigger(value, cursor);
    if (!found) {
      dismissed.current = null;
      setTrigger(null);
      return;
    }
    const key = `${found.start}:${found.query}`;
    if (dismissed.current === key) {
      setTrigger(null);
      return;
    }
    setTrigger(found);
  };

  const choose = (item: HelperContextReference) => {
    if (!trigger || !scopeKey) return;
    const label = helperReferenceLabel(item);
    const { text: nextText, cursor: nextCursor } = applyMentionReplacement(draft, trigger, label);
    editDraft(nextText);
    onAddReference(item, MAX_HELPER_REFERENCES);
    setTrigger(null);
    dismissed.current = null;
    requestAnimationFrame(() => {
      const node = input.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!mentionOpen || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (trigger) dismissed.current = `${trigger.start}:${trigger.query}`;
      setTrigger(null);
      return;
    }
    if (!items.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setIndex((current) => (current + 1) % items.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setIndex((current) => (current - 1 + items.length) % items.length);
    } else if (
      (event.key === 'Enter' || event.key === 'Tab') &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      const chosen = items[index];
      if (chosen) choose(chosen);
    }
  };

  return {
    open: mentionOpen,
    items,
    loading,
    selectedIndex: index,
    setSelectedIndex: setIndex,
    syncTrigger,
    choose,
    handleKeyDown,
  };
}
