"use client";

import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { listConversations } from "@/lib/api";

export const CONVERSATIONS_KEY = ["conversations"] as const;

/** "+ New chat" and a menu of the user's conversations, newest first. */
export function ConversationList({
  activeId,
  onSelect,
  onNew,
}: {
  activeId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
}) {
  const { data } = useQuery({ queryKey: CONVERSATIONS_KEY, queryFn: listConversations });
  const chats = data ?? [];

  return (
    <div className="flex items-center gap-2">
      <Button type="button" variant="outline" size="sm" aria-label="New chat" onClick={onNew}>
        <Plus /> <span className="hidden sm:inline">New chat</span>
      </Button>
      {chats.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="sm">
              Chats <ChevronDown />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-80 w-72 overflow-y-auto">
            {chats.map((c) => (
              <DropdownMenuItem
                key={c.id}
                aria-current={c.id === activeId ? "true" : undefined}
                className={c.id === activeId ? "font-medium" : undefined}
                onSelect={() => onSelect(c.id)}
              >
                <span className="truncate">{c.title}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
