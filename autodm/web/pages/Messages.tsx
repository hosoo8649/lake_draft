import { IconPencilLine, IconPlusLine, IconTrashcanLine } from "@karrotmarket/react-monochrome-icon";
import { HStack, PrefixIcon, Text, VStack } from "@seed-design/react";
import { useEffect, useState } from "react";
import { ActionButton } from "seed-design/ui/action-button";
import { Badge } from "seed-design/ui/badge";
import { Callout } from "seed-design/ui/callout";
import { Switch } from "seed-design/ui/switch";
import { LIMITS } from "@shared/limits";
import type { DMButton, HiddenComment, MessageRuleType, MessageRuleView, ModerationSettings } from "@shared/types";
import { validateMessage } from "@shared/validation";
import { KeywordInput } from "../components/automation/KeywordInput";
import { ButtonsEditor } from "../components/dm/sheets";
import { PersonalTextArea } from "../components/dm/TextVariants";
import { useConfirm, useErrorToast, useToast } from "../components/feedback";
import { TextInput } from "../components/fields";
import { Modal } from "../components/Modal";
import { EmptyState, IconBtn, Loading, PageHeader, Section } from "../components/ui";
import { api, useApi } from "../lib/api";
import { useAppState } from "../lib/appState";
import { fmtNumber, fmtRelative } from "../lib/format";

interface RulesData {
  rules: MessageRuleView[];
  iceBreakerSync: { at: number; ok: boolean; error?: string } | null;
}
type ModerationData = ModerationSettings & { recent: HiddenComment[] };

interface Draft {
  id?: string;
  type: MessageRuleType;
  enabled: boolean;
  keywords: string[];
  question: string;
  text: string;
  buttons: DMButton[];
}

const TYPE: Record<MessageRuleType, { title: string; description: string; empty: string; ideas: string[]; sample: string }> = {
  storyMention: {
    title: "스토리 멘션 감사 DM",
    description: "팬이 자기 스토리에서 나를 @멘션하면 감사 DM을 보내요.",
    empty: "멘션해 준 팬에게 고마움을 전하고 링크를 함께 보내 보세요.",
    ideas: [],
    sample: "{이름}님 스토리에 올려 주셔서 고마워요 💛",
  },
  storyReply: {
    title: "스토리 답장",
    description: "팬이 내 스토리에 답장하면 DM을 보내요. 키워드를 비우면 모든 답장에 보내요.",
    empty: "스토리에 '할인'이라고 답장하면 쿠폰을 보내는 식으로 써 보세요.",
    ideas: ["할인", "링크", "궁금", "참여"],
    sample: "스토리 보고 답장 주셔서 고마워요! 링크 보내드려요",
  },
  keyword: {
    title: "DM 키워드",
    description: "팬이 보낸 DM에 키워드가 들어 있으면 답장해요. (문장 안에 있어도 돼요)",
    empty: "자주 묻는 '가격'·'구매'·'링크' 같은 말에 바로 답해 보세요.",
    ideas: ["링크", "가격", "구매", "신청", "공구"],
    sample: "문의 주셔서 고마워요! 자세한 내용은 아래 링크에서 볼 수 있어요",
  },
  iceBreaker: {
    title: "대화 시작 질문",
    description: `팬이 처음 DM 창을 열면 보이는 질문 버튼이에요 (최대 ${LIMITS.iceBreakers}개, 휴대폰 앱에서만 보여요). 누르면 정해 둔 답장을 보내요.`,
    empty: "'공구 언제 해요?', '협업 문의는 어디로?'처럼 자주 받는 질문을 올려 두세요.",
    ideas: [],
    sample: "다음 공구는 월요일 저녁 8시에 열려요!",
  },
};
const ORDER: MessageRuleType[] = ["storyMention", "storyReply", "keyword", "iceBreaker"];

/**
 * 메시지 자동 응답 — 팬이 먼저 보낸 DM·스토리 답장·스토리 멘션·질문 버튼에 답해요 (24시간 규칙 안에서)
 * 그리고 악성·스팸 댓글 자동 숨김
 */
export function MessagesPage() {
  const { state, links } = useAppState();
  const rules = useApi<RulesData>("/message-rules");
  const toast = useToast();
  const onError = useErrorToast();
  const confirm = useConfirm();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!state || !rules.data) return <Loading />;
  const all = rules.data.rules;

  const open = (type: MessageRuleType, r?: MessageRuleView) =>
    setDraft(
      r
        ? { id: r.id, type: r.type, enabled: r.enabled, keywords: r.keywords, question: r.question ?? "", text: r.text, buttons: r.buttons }
        : { type, enabled: true, keywords: [], question: "", text: TYPE[type].sample, buttons: [] },
    );

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      const body = { type: draft.type, enabled: draft.enabled, keywords: draft.keywords, question: draft.question, text: draft.text, buttons: draft.buttons };
      if (draft.id) await api(`/message-rules/${draft.id}`, { method: "PUT", body });
      else await api("/message-rules", { body });
      await rules.reload();
      setDraft(null);
      toast("자동 응답을 저장했어요", "positive");
    } catch (e) {
      onError(e);
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (r: MessageRuleView, enabled: boolean) => {
    setBusyId(r.id);
    try {
      await api(`/message-rules/${r.id}`, { method: "PUT", body: { enabled } });
      await rules.reload();
      toast(enabled ? "자동 응답을 켰어요" : "자동 응답을 껐어요", enabled ? "positive" : "default");
    } catch (e) {
      onError(e);
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (r: MessageRuleView) => {
    const ok = await confirm({ title: "자동 응답을 지울까요?", description: "이미 보낸 DM의 버튼 링크는 그대로 열려요.", confirmLabel: "삭제", danger: true });
    if (!ok) return;
    try {
      await api(`/message-rules/${r.id}`, { method: "DELETE" });
      await rules.reload();
      toast("자동 응답을 지웠어요");
    } catch (e) {
      onError(e);
    }
  };

  const resync = async () => {
    try {
      const r = await api<{ ok: boolean; error?: string }>("/ice-breakers/sync", { body: {} });
      await rules.reload();
      if (r.ok) toast("대화 시작 질문을 인스타그램에 반영했어요", "positive");
      else onError(new Error(r.error ?? "반영하지 못했어요"));
    } catch (e) {
      onError(e);
    }
  };

  return (
    <div className="page page--narrow">
      <PageHeader title="메시지 자동 응답" description="팬이 먼저 보낸 DM·스토리 답장·스토리 멘션·질문 버튼에 자동으로 답해요" />
      <VStack gap="x5">
        <Callout
          tone="informative"
          title="팬이 먼저 말을 걸었을 때만 답해요"
          description="인스타그램 규칙상 팬이 DM을 보내거나 스토리에 반응한 뒤 24시간 안에만 보낼 수 있어요. 같은 팬에게 같은 답장은 24시간에 한 번만 보내요(질문 버튼은 다시 누르면 다시 답해요). 게시물 공유·DM 코드 자동화가 있으면 그쪽이 먼저예요."
        />

        {ORDER.map((type) => {
          const list = all.filter((r) => r.type === type);
          const single = type === "storyMention";
          const full = type === "iceBreaker" && list.filter((r) => r.enabled).length >= LIMITS.iceBreakers;
          return (
            <Section
              key={type}
              title={TYPE[type].title}
              description={TYPE[type].description}
              actions={
                !(single && list.length) && (
                  <ActionButton size="small" variant="neutralWeak" disabled={full} onClick={() => open(type)}>
                    <PrefixIcon svg={<IconPlusLine />} />
                    {single ? "만들기" : "추가"}
                  </ActionButton>
                )
              }
            >
              <VStack gap="x2">
                {type === "iceBreaker" && rules.data!.iceBreakerSync && !rules.data!.iceBreakerSync.ok && (
                  <Callout
                    tone="critical"
                    title="인스타그램에 반영하지 못했어요"
                    description={`${rules.data!.iceBreakerSync.error ?? "알 수 없는 오류"} — 연결 상태를 확인하고 다시 반영해 주세요.`}
                    linkProps={{ children: "다시 반영", onClick: resync }}
                  />
                )}
                {list.length === 0 ? (
                  <Text textStyle="t4Regular" color="fg.neutralMuted">
                    {TYPE[type].empty}
                  </Text>
                ) : (
                  list.map((r) => (
                    <RuleRow key={r.id} r={r} busy={busyId === r.id} onToggle={(v) => toggle(r, v)} onEdit={() => open(type, r)} onDelete={() => remove(r)} />
                  ))
                )}
              </VStack>
            </Section>
          );
        })}

        <ModerationSection />
      </VStack>

      <RuleEditor draft={draft} saving={saving} links={links} onChange={setDraft} onClose={() => setDraft(null)} onSave={save} />
    </div>
  );
}

function RuleRow(props: { r: MessageRuleView; busy: boolean; onToggle: (v: boolean) => void; onEdit: () => void; onDelete: () => void }) {
  const { r } = props;
  const heading = r.type === "iceBreaker" ? r.question : r.type === "storyMention" ? "스토리에서 나를 멘션하면" : r.keywords.length ? r.keywords.join(" · ") : "모든 스토리 답장";
  return (
    <HStack gap="x3" className="card" align="center" style={{ padding: "12px 16px" }}>
      <VStack gap="x0_5" grow style={{ minWidth: 0 }}>
        <HStack gap="x1_5" align="center" wrap>
          <Text textStyle="t5Bold">{heading}</Text>
          {!r.enabled && (
            <Badge size="medium" variant="weak" tone="neutral">
              꺼짐
            </Badge>
          )}
        </HStack>
        <Text textStyle="t3Regular" color="fg.neutralMuted" maxLines={2}>
          {r.text}
          {r.buttons.length > 0 && ` · 버튼 ${r.buttons.length}개`}
        </Text>
        <Text textStyle="t2Regular" color="fg.neutralSubtle">
          보냄 {fmtNumber(r.stats.sent)} · 클릭 {fmtNumber(r.stats.clicks)}
        </Text>
      </VStack>
      <Switch checked={r.enabled} disabled={props.busy} onCheckedChange={props.onToggle} aria-label="자동 응답 켜고 끄기" />
      <IconBtn label="수정" icon={<IconPencilLine />} onClick={props.onEdit} />
      <IconBtn label="삭제" icon={<IconTrashcanLine />} onClick={props.onDelete} />
    </HStack>
  );
}

function RuleEditor(props: {
  draft: Draft | null;
  saving: boolean;
  links: ReturnType<typeof useAppState>["links"];
  onChange: (d: Draft) => void;
  onClose: () => void;
  onSave: () => void;
}) {
  const d = props.draft;
  const t = d ? TYPE[d.type] : null;
  const msgErrors = d && d.text.trim() ? validateMessage({ format: "text", text: d.text, buttons: d.buttons, cards: [] }, { allowCarousel: false, maxButtons: LIMITS.buttonsPerMessage, label: "" }) : [];
  const needKeywords = d?.type === "keyword" && d.keywords.length === 0;
  const needQuestion = d?.type === "iceBreaker" && !d.question.trim();
  return (
    <Modal
      open={!!d}
      onClose={props.onClose}
      title={d ? `${t!.title} ${d.id ? "수정" : "만들기"}` : ""}
      primary={{ label: "저장", onClick: props.onSave, loading: props.saving, disabled: !d?.text.trim() || msgErrors.length > 0 || needKeywords || needQuestion }}
    >
      {d && (
        <VStack gap="x4">
          {(d.type === "keyword" || d.type === "storyReply") && (
            <KeywordInput
              keywords={d.keywords}
              onChange={(keywords) => props.onChange({ ...d, keywords })}
              usedOnPost={[]}
              ideas={t!.ideas}
              showEmptyError={d.type === "keyword"}
              hint={d.type === "storyReply" ? "비우면 모든 스토리 답장에 보내요. 문장 안에 들어 있어도 알아봐요." : "문장 안에 들어 있어도 알아봐요 (띄어쓰기는 무시해요)."}
            />
          )}
          {d.type === "iceBreaker" && (
            <TextInput
              label="질문"
              placeholder="예) 공구 언제 해요?"
              value={d.question}
              onChange={(question) => props.onChange({ ...d, question })}
              max={LIMITS.iceBreakerQuestion}
              autoFocus
            />
          )}
          <PersonalTextArea label="보낼 DM" value={d.text} onChange={(text) => props.onChange({ ...d, text })} rows={4} />
          <ButtonsEditor buttons={d.buttons} max={LIMITS.buttonsPerMessage} links={props.links} onChange={(buttons) => props.onChange({ ...d, buttons })} />
          {msgErrors.length > 0 && (
            <Text textStyle="t3Regular" color="fg.critical">
              {msgErrors[0]}
            </Text>
          )}
        </VStack>
      )}
    </Modal>
  );
}

/** 악성·스팸 댓글 자동 숨김 */
function ModerationSection() {
  const mod = useApi<ModerationData>("/moderation");
  const toast = useToast();
  const onError = useErrorToast();
  const [keywords, setKeywords] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (mod.data && keywords === null) setKeywords(mod.data.keywords);
  }, [mod.data, keywords]);
  if (!mod.data || keywords === null) return null;
  const dirty = JSON.stringify(keywords) !== JSON.stringify(mod.data.keywords);

  const put = async (body: Partial<ModerationSettings>, msg: string) => {
    setSaving(true);
    try {
      const next = await api<ModerationData>("/moderation", { method: "PUT", body });
      mod.setData(next);
      setKeywords(next.keywords);
      toast(msg, "positive");
    } catch (e) {
      onError(e);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Section title="악성·스팸 댓글 자동 숨김" description="이 단어가 들어간 댓글은 자동으로 숨기고 DM도 보내지 않아요. 숨긴 댓글은 쓴 사람과 그 친구에게만 보여요.">
      <VStack gap="x3">
        <HStack gap="x2" align="center">
          <Switch
            checked={mod.data.enabled}
            disabled={saving || (!mod.data.enabled && keywords.length === 0)}
            onCheckedChange={(enabled) => void put({ enabled, keywords }, enabled ? "자동 숨김을 켰어요" : "자동 숨김을 껐어요")}
            aria-label="댓글 자동 숨김 켜고 끄기"
          />
          <Text textStyle="t4Medium">{mod.data.enabled ? "켜짐" : "꺼짐"}</Text>
        </HStack>
        <KeywordInput
          keywords={keywords}
          onChange={setKeywords}
          usedOnPost={[]}
          ideas={["부업", "텔레그램", "팔로워 구매", "광고 문의", "수익 인증"]}
          hint="문장 안에 들어 있어도 알아봐요 (띄어쓰기는 무시해요). 내 댓글은 숨기지 않아요."
        />
        {dirty && (
          <HStack gap="x2">
            <ActionButton variant="neutralSolid" loading={saving} onClick={() => void put({ keywords, enabled: mod.data!.enabled && keywords.length > 0 }, "숨길 단어를 저장했어요")}>
              저장
            </ActionButton>
            <ActionButton variant="ghost" onClick={() => setKeywords(mod.data!.keywords)}>
              되돌리기
            </ActionButton>
          </HStack>
        )}
        {mod.data.recent.length === 0 ? (
          <EmptyState emoji="🛡️" title="숨긴 댓글이 없어요" description="자동으로 숨긴 댓글이 여기에 최근 50개까지 보여요." />
        ) : (
          <VStack gap="x1">
            <Text textStyle="t4Bold">최근 숨긴 댓글</Text>
            {mod.data.recent.map((h) => (
              <Text key={h.id} textStyle="t3Regular" color={h.error ? "fg.critical" : "fg.neutralMuted"}>
                @{h.username} · “{h.text.slice(0, 60)}” · {h.keyword} · {fmtRelative(h.at)}
                {h.error && ` · 숨기지 못했어요 (${h.error})`}
              </Text>
            ))}
          </VStack>
        )}
      </VStack>
    </Section>
  );
}
