import { airRegiReadyForStore } from "@/lib/airregi/service";
import Link from "next/link";
import { AppShell } from "@/components/layout/app-shell";
import { StoreBusinessNav } from "@/components/phase2/store-business-nav";
import { PageHeader } from "@/components/ui/page-header";
import { getIndustryConfig } from "@/config/industries";
import { getStoreAccountingIntegration, getStorePaymentIntegration } from "@/lib/phase6/compliance-data";
import { integrationStatusLabels, labelFor } from "@/lib/status-labels";
import { getStore } from "@/lib/stores";
import { canManageOrganization } from "@/lib/auth/server";

export default async function StoreIntegrationsPage({ params }: { params: Promise<{ storeId: string }> }) {
  const { storeId } = await params;
  const store = await getStore(storeId);
  const industry = getIndustryConfig(store.industry_type_key);
  const mayConnectPOS = await canManageOrganization(store.organization_id);
  const airRegiReady = mayConnectPOS && airRegiReadyForStore(store.id);
  const [stripe, freee] = await Promise.all([
    getStorePaymentIntegration(store.id, "stripe"),
    getStoreAccountingIntegration(store.id, "freee")
  ]);

  return (
    <AppShell>
      <PageHeader
        eyebrow={industry.name}
        title="店舗外部連携"
        description="店舗で利用する決済URL、会計CSV、Google連携などを管理します。"
      />
      <StoreBusinessNav store={store} />
      <p className="notice success">外部連携情報を整えると、AIOが請求・入金・会計・集客導線をひとつの店舗データとして扱いやすくなります。</p>
      <section className="grid cols-3">
        {mayConnectPOS ? <article className="card">
          <h3>Square売上連携</h3>
          <p>Squareの店舗を確認し、完了した売上と返品・返金を読み取り専用で取り込みます。</p>
          <Link className="button secondary" href={`/stores/${store.id}/settings/integrations/square`}>Squareの接続を確認</Link>
        </article> : null}
        {mayConnectPOS ? <article className="card">
          <h3>Airレジ売上連携</h3>
          <p>Airレジの売上と、会計に一致した商品明細を読み取り専用で取り込みます。</p>
          <p><span className="badge">{airRegiReady ? "読み取り専用" : "接続準備中"}</span></p>
          <Link className="button secondary" href={`/stores/${store.id}/settings/integrations/airregi`}>{airRegiReady ? "Airレジの接続を確認" : "準備状況を確認"}</Link>
        </article> : null}
        <article className="card">
          <h3>予約サービス連携</h3>
          <p>STORES 予約、RESERVA、minimoなど8媒体のAPI・提携条件と、この店舗の申請状況を確認します。</p>
          <p><span className="badge">読み取り専用から開始</span></p>
          <Link className="button secondary" href={`/stores/${store.id}/bookings/integrations`}>予約サービスを確認</Link>
        </article>
        <article className="card">
          <h3>Stripe決済連携</h3>
          <p>店舗自身のStripeアカウント接続、請求書ごとの決済URL、入金状況、外部決済履歴を管理します。</p>
          <p><span className="badge">{labelFor(integrationStatusLabels, stripe?.status)}</span></p>
          <Link className="button secondary" href={`/stores/${store.id}/settings/payments/stripe`}>設定する</Link>
        </article>
        <article className="card">
          <h3>freee会計連携</h3>
          <p>freee事業所情報と、freee向けCSV出力を管理します。</p>
          <p><span className="badge">{labelFor(integrationStatusLabels, freee?.status)}</span></p>
          <Link className="button secondary" href={`/stores/${store.id}/settings/accounting/freee`}>設定する</Link>
        </article>
        <article className="card">
          <h3>利用プラン</h3>
          <p>契約中のプランや利用上限は、設定画面で確認できます。</p>
          <Link className="button secondary" href="/settings">設定を確認</Link>
        </article>
      </section>
    </AppShell>
  );
}
