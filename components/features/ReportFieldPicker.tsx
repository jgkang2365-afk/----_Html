"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Search } from "lucide-react";
import { Input } from "@/components/ui/Input";
import { fieldByKey, REPORT_FIELDS, reportFieldSearchText } from "@/lib/custom-reports/fields";
import { cn } from "@/lib/utils";

interface Props {
  value: string;
  onChange: (field: string) => void;
}

export function ReportFieldPicker({ value, onChange }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const listId = useId();
  // 검색 중인 문자열은 선택한 필드 및 실제 조회 조건과 분리한다.
  const [query, setQuery] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const open = query !== null;
  const term = reportFieldSearchText(query ?? "");
  const options = term
    ? REPORT_FIELDS.filter(field => reportFieldSearchText(field.label).includes(term))
    : REPORT_FIELDS;
  const active = options[index];
  const label = fieldByKey.get(value)?.label ?? "";

  function showList() {
    if (open) return;
    setIndex(Math.max(0, REPORT_FIELDS.findIndex(field => field.key === value)));
    setQuery("");
  }

  function choose(key: string) {
    setQuery(null);
    if (key !== value) onChange(key);
  }

  useEffect(() => {
    if (!open) {
      if (document.activeElement === input.current) input.current?.select();
      return;
    }
    // 필터 행의 스크롤 영역 밖에 목록을 띄우고, 행이 이동하면 닫는다.
    const closeOnScroll = (event: Event) => {
      if (event.target !== list.current) setQuery(null);
    };
    window.addEventListener("scroll", closeOnScroll, true);
    window.addEventListener("resize", closeOnScroll);
    return () => {
      window.removeEventListener("scroll", closeOnScroll, true);
      window.removeEventListener("resize", closeOnScroll);
    };
  }, [open]);

  useEffect(() => {
    if (open && active) {
      list.current?.children[index]?.scrollIntoView({ block: "nearest" });
    }
  }, [open, index, active]);

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) return showList();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setIndex(Math.max(0, Math.min(options.length - 1, index + step)));
    } else if (open && event.key === "Enter") {
      event.preventDefault();
      if (active) choose(active.key);
    } else if (open && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setQuery(null);
    }
  }

  const rect = open ? input.current?.getBoundingClientRect() : null;
  const above = rect && window.innerHeight - rect.bottom < 256 && rect.top > window.innerHeight - rect.bottom;
  return (
    <div className="relative w-52 max-w-full">
      <Search aria-hidden size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-text-500" />
      <Input
        ref={input}
        role="combobox"
        aria-label="필터 항목"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active ? `${listId}-${active.key}` : undefined}
        autoComplete="off"
        placeholder="항목 검색"
        value={query ?? label}
        onFocus={showList}
        onClick={showList}
        onBlur={() => setQuery(null)}
        onChange={event => { setQuery(event.target.value); setIndex(0); }}
        onKeyDown={handleKeyDown}
        className="h-9 md:h-9 pl-8 pr-7 py-1.5 text-sm"
      />
      <ChevronDown aria-hidden size={16} className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-text-500" />
      {rect && createPortal(
        <ul
          ref={list}
          id={listId}
          role="listbox"
          aria-label="필터 항목 검색 결과"
          className="fixed z-[100] overflow-y-auto overscroll-contain rounded-lg border border-slate-200 bg-white py-1 shadow-lg"
          style={{
            left: rect.left, width: rect.width,
            maxHeight: Math.min(252, (above ? rect.top : window.innerHeight - rect.bottom) - 8),
            ...(above ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }),
          }}
          onMouseDown={event => event.preventDefault()}
        >
          {options.map((field, i) => (
            <li
              key={field.key}
              id={`${listId}-${field.key}`}
              role="option"
              aria-selected={field.key === value}
              onClick={() => choose(field.key)}
              className={cn(
                "cursor-pointer px-3 py-2 text-sm text-text-800 hover:bg-primary-50",
                field.key === value && "font-semibold text-primary-700",
                i === index && "bg-primary-100 text-primary-800",
              )}
            >
              {field.label}
            </li>
          ))}
          {!options.length && <li role="status" className="px-3 py-2 text-sm text-text-500">일치하는 항목이 없습니다.</li>}
        </ul>,
        document.body
      )}
    </div>
  );
}
