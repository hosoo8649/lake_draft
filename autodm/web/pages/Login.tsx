import { Text, VStack } from "@seed-design/react";
import { useState } from "react";
import { ActionButton } from "seed-design/ui/action-button";
import { Callout } from "seed-design/ui/callout";
import { TextInput } from "../components/fields";
import { ApiError, api } from "../lib/api";

/** 캐롤DM 주소·다른 기기에서 관리 화면을 열었을 때 */
export function LoginPage() {
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api("/login", { body: { password: pw } });
      window.location.reload();
    } catch (e) {
      setErr(e instanceof ApiError ? e.details[0] : "로그인하지 못했어요");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="page page--narrow">
      <div className="hero">
        <div className="hero__emoji">🔒</div>
        <Text as="h1" textStyle="t9Bold">
          캐롤DM 관리자 로그인
        </Text>
        <Text as="p" textStyle="t4Regular" color="fg.neutralMuted" style={{ marginTop: 8 }}>
          관리자 비밀번호를 넣어 주세요.
        </Text>
      </div>
      <VStack gap="x4" className="card" style={{ maxWidth: 420, margin: "0 auto" }}>
        <TextInput label="관리자 비밀번호" type="password" value={pw} onChange={setPw} onEnter={submit} error={err ?? undefined} autoFocus />
        <ActionButton variant="brandSolid" size="large" loading={busy} disabled={!pw} onClick={submit}>
          로그인
        </ActionButton>
        <Callout
          tone="neutral"
          description="서버에 설치했다면 .env(서버는 /etc/caroldm/caroldm.env)의 ADMIN_PASSWORD예요. PC에서 켰다면 켤 때 터미널에 보이고, 그 PC의 설정 › 관리자 비밀번호에서도 볼 수 있어요."
        />
      </VStack>
    </div>
  );
}
