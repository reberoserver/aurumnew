import React from 'react';
import { X, ShieldCheck, FileText, Lock, RefreshCw, AlertCircle } from 'lucide-react';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import { MARKET_CONFIG } from '../config/market.ts';

interface LegalModalProps {
  topic: string | null;
  onClose: () => void;
}

export const LegalModal: React.FC<LegalModalProps> = ({ topic, onClose }) => {
  const { language, t, formatMoney } = useLanguage();

  if (!topic) return null;

  const isFr = language === 'fr';
  const isLn = language === 'ln';
  const minPayout = formatMoney(MARKET_CONFIG.minimumPayoutUsdCents, 'USD');

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-150">
      <div className="relative w-full max-w-3xl max-h-[85vh] bg-[#101827] border border-slate-700/80 rounded-xl shadow-2xl flex flex-col overflow-hidden text-slate-200">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800 bg-[#0c121e]">
          <div className="flex items-center gap-2.5">
            {topic === 'TERMS' && <FileText className="w-5 h-5 text-amber-400" />}
            {topic === 'PRIVACY' && <Lock className="w-5 h-5 text-amber-400" />}
            {topic === 'REFUND' && <RefreshCw className="w-5 h-5 text-amber-400" />}
            {topic === 'REGULATORY' && <ShieldCheck className="w-5 h-5 text-amber-400" />}
            <h3 className="text-base font-bold text-white font-display">
              {t(`legal.title.${topic}`)}
            </h3>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-md text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
            aria-label={t('common.closeModal')}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-6 overflow-y-auto space-y-4 text-xs text-slate-300 leading-relaxed">
          <div className="p-3 bg-amber-500/10 border border-amber-500/30 rounded-lg flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="text-[11px] text-amber-200/95 leading-relaxed">
              <strong>{t('legal.badgeLabel')}</strong> {t('legal.noticeBanner')}
            </div>
          </div>

          {topic === 'TERMS' && (
            <>
              <p className="font-semibold text-slate-100">
                {isFr
                  ? '1. Périmètre opérationnel à Kinshasa (RDC)'
                  : isLn
                  ? '1. Esika ya misala na Kinshasa (RDC)'
                  : '1. Operational Scope in Kinshasa (DRC)'}
              </p>
              <p>
                {isFr
                  ? 'AURUM opère une place de marché de missions numériques et d’audits terrain ciblant Kinshasa et la République Démocratique du Congo. Toutes les opérations actives (abonnements, dépôts clients, budgets de tâches, récompenses, commissions et retraits) s’effectuent exclusivement en dollars américains (USD) et exigent un abonnement actif ainsi qu’une vérification d’identité KYC.'
                  : isLn
                  ? 'AURUM ezali esika ya misala na Kinshasa mpe RDC. Misala nyonso ya sika esalemaka kaka na dollar américain (USD) mpe esengaka abonnement mpe botali KYC.'
                  : 'AURUM operates a structured digital work and field audit marketplace launching in Kinshasa, Democratic Republic of the Congo. All active operations (memberships, client deposits, task budgets, rewards, commissions, and withdrawals) run exclusively in US Dollars (USD) and require active membership and KYC verification.'}
              </p>
              <p className="font-semibold text-slate-100">
                {isFr
                  ? '2. Statut de prestataire indépendant'
                  : isLn
                  ? '2. Mosali na lipanda'
                  : '2. Independent Contractor Status'}
              </p>
              <p>
                {isFr
                  ? 'Les membres exécutent les missions en tant que contributeurs indépendants (enquêteurs, traducteurs, testeurs QA). L’acceptation d’une mission ne crée aucun lien de salariat ou de mandat.'
                  : isLn
                  ? 'Basali basalaka misala na lipanda lokola balukiluki to babongoli.'
                  : 'Members act strictly as independent researchers, translators, or QA testers. Accepting a task does not create employment, agency, or partnership status.'}
              </p>
              <p className="font-semibold text-slate-100">
                {isFr
                  ? '3. Contrôle Qualité & Règlements du vendredi'
                  : isLn
                  ? '3. Botali Qualité & Lifuti ya mokolo ya mitano'
                  : '3. Quality Review & Friday Settlements'}
              </p>
              <p>
                {isFr
                  ? `Les récompenses ne sont créditées en USD qu’après validation manuelle par un réviseur QA. Les canaux Mobile Money RDC (Vodacom M-Pesa, Orange Money, Airtel Money) n’étant pas encore activés et Pesapal USD restant soumis à la vérification de transactions réelles en production, les règlements approuvés suivent la file manuelle auditée de trésorerie USD (seuil minimum : ${minPayout}). Les anciens écritures historiques CDF/RWF sont conservées en lecture seule sans conversion implicite.`
                  : isLn
                  ? `Lifuti ya USD ekotaka kaka sima ya botali QA. Mobile Money RDC epesameli naino nzela te mpe Pesapal USD ezali kozela botali ya solo; lifuti esalemaka na trésorerie USD ya Kinshasa (mbongo ya moke : ${minPayout}).`
                  : `Rewards credit in USD strictly upon manual QA verification. Because DRC Mobile Money rails (M-Pesa, Orange Money, Airtel Money) are not yet approved and Pesapal USD remains subject to live production settlement verification, approved payouts follow the audited manual USD treasury queue (minimum threshold: ${minPayout}). Historical CDF/RWF records remain segregated read-only without implicit conversion.`}
              </p>
            </>
          )}

          {topic === 'PRIVACY' && (
            <>
              <p className="font-semibold text-slate-100">
                {isFr
                  ? '1. Données collectées & Finalité (En attente de revue juridique RDC)'
                  : isLn
                  ? '1. Bobateli Sango ya Moto (RDC)'
                  : '1. Data Collection Notice (Pending Formal DRC Legal Review)'}
              </p>
              <p>
                {isFr
                  ? `AURUM collecte uniquement les informations nécessaires à l’authentification, à la vérification d’identité KYC (carte d’électeur ou passeport RDC, téléphone +243) et à l’audit des règlements. Pour toute question : ${MARKET_CONFIG.complianceEmail}.`
                  : isLn
                  ? `AURUM ebombaka kaka sango esengeli mpo na KYC (carte d’électeur to passeport RDC, +243) mpe lifuti. Contact : ${MARKET_CONFIG.complianceEmail}.`
                  : `AURUM collects personal details solely for authentication, KYC identity verification (DRC voter card or passport, +243 contact), and settlement auditing. Contact: ${MARKET_CONFIG.complianceEmail}.`}
              </p>
              <p className="font-semibold text-slate-100">
                {isFr
                  ? '2. Sécurité & Journalisation'
                  : isLn
                  ? '2. Bobateli & Journal d’audit'
                  : '2. Storage Security & Audit Trails'}
              </p>
              <p>
                {isFr
                  ? 'Les journaux d’audit conservent la trace des accès administratifs, validations KYC et décisions financières. Aucune donnée personnelle n’est vendue à des tiers.'
                  : isLn
                  ? 'Journal d’audit ebombaka bilembeteli ya misala nyonso ya mbongo. Sango na yo etekamaka te.'
                  : 'Administrative actions, KYC reviews, and ledger transactions are recorded in immutable audit logs. Personal data is never sold to third parties.'}
              </p>
            </>
          )}

          {topic === 'REFUND' && (
            <>
              <p className="font-semibold text-slate-100">
                {isFr
                  ? '1. Résiliation du renouvellement'
                  : isLn
                  ? '1. Kokatisa abonnement'
                  : '1. Subscription Cancellation'}
              </p>
              <p>
                {isFr
                  ? 'Les membres peuvent désactiver le renouvellement automatique à tout moment depuis leur espace membre. L’accès reste actif jusqu’à la fin de la période en cours.'
                  : isLn
                  ? 'Okoki kokatisa kozongela ya abonnement ntango nyonso.'
                  : 'Members may cancel auto-renewal at any time from their Member Dashboard while retaining access until the end of the current billing period.'}
              </p>
              <p className="font-semibold text-slate-100">
                {isFr
                  ? '2. Remboursement sous 7 jours (abonnements inutilisés)'
                  : isLn
                  ? '2. Kozongisa mbongo na mikolo 7'
                  : '2. 7-Day Refund Window for Unused Subscriptions'}
              </p>
              <p>
                {isFr
                  ? `Si aucune mission financée n’a été acceptée ou soumise dans les 7 jours suivant le paiement, un remboursement intégral en USD peut être demandé à ${MARKET_CONFIG.billingEmail}.`
                  : isLn
                  ? `Soki ozui mosala te na mikolo 7, okoki kosenga kozongisa mbongo na USD na ${MARKET_CONFIG.billingEmail}.`
                  : `If no funded task is claimed or submitted within 7 days of activation, members may request a full USD refund at ${MARKET_CONFIG.billingEmail}.`}
              </p>
            </>
          )}

          {topic === 'REGULATORY' && (
            <>
              <p className="font-semibold text-slate-100">
                {isFr
                  ? '1. Séparation stricte des budgets et des cotisations'
                  : isLn
                  ? '1. Bokabwani ya mbongo ya misala'
                  : '1. Strict Separation of Subscriptions and Task Funding'}
              </p>
              <p>
                {isFr
                  ? 'Toutes les missions rémunérées réelles doivent être préalablement adossées à une allocation d’entreprise vérifiée ou à un dépôt client prépayé. Les frais d’adhésion ne financent jamais les récompenses de parrainage ou de tâches.'
                  : isLn
                  ? 'Mosala nyonso ya solo esengeli ezala na mbongo ya kompani to ya client liboso ebima. Mbongo ya abonnement efutaka misala te.'
                  : 'Every live funded task is backed by verified company fund allocations or prepaid client balances prior to publication. Membership fees are never pooled to pay other members.'}
              </p>
              <p className="font-semibold text-slate-100">
                {isFr
                  ? '2. Aucune promesse de revenu garanti'
                  : isLn
                  ? '2. Elaka ya mbongo ya pamba ezali te'
                  : '2. No Guaranteed Income Claims'}
              </p>
              <p>
                {isFr
                  ? 'AURUM ne promet ni rendement passif ni revenu fixe. Les gains réels dépendent exclusivement de l’exécution vérifiée de missions commerciales approuvées. Les textes juridiques définitifs pour la RDC sont en cours de finalisation avec les conseils locaux.'
                  : isLn
                  ? 'AURUM elakaka mbongo ya ofele te. Lifuti eutaka kaka na misala oyo esalemi mpe etalami.'
                  : 'AURUM makes zero passive income or guaranteed earning promises. Actual rewards depend solely on verified task completion. Final DRC statutory texts remain pending formal DRC legal review.'}
              </p>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3 border-t border-slate-800 bg-[#0c121e] flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-2 text-xs font-semibold text-slate-200 bg-slate-800 hover:bg-slate-700 rounded-lg transition-colors"
          >
            {t('legal.closeBtn')}
          </button>
        </div>
      </div>
    </div>
  );
};
