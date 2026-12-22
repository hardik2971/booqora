import type { Metadata } from "next";
import { Reveal } from "@/components/motion";
import { PricingPlans } from "@/components/pricing-plans";
import { AuroraHero, Breadcrumbs, CtaBand, FaqSection, JsonLd, breadcrumbLd } from "@/components/sections";
import { Eyebrow } from "@/components/ui-kit";

const description =
  "Booqora plans and prices for rental businesses: start with a free trial, then choose a monthly or yearly plan for your team, products and online store.";

export const metadata: Metadata = {
  title: "Pricing — Plans for Rental Businesses",
  description,
  alternates: { canonical: "/pricing" },
  openGraph: { title: "Booqora Pricing", description, url: "/pricing" },
};

const faqs = [
  {
    q: "Do booking payments from my customers go through Booqora?",
    a: "No. You connect your own Razorpay, Stripe or PayPal account, and your customers' payments go straight to it. Your Booqora plan is a separate fee for using the software.",
  },
  {
    q: "Can I change my plan later?",
    a: "Yes. The workspace owner can move to another plan at any time in Settings → Plan & billing. The new limits apply as soon as the change goes through.",
  },
  {
    q: "How does cancelling work?",
    a: "You can cancel at any time. Your plan stays active until the end of the period you have already paid for, and it does not renew after that.",
  },
  {
    q: "What happens if my plan ends?",
    a: "Your workspace moves to the free plan, or becomes read-only if there is no free plan. Nothing is deleted: choose a plan again and you can carry on where you left off.",
  },
  {
    q: "What counts towards the limits?",
    a: "Team members are the people who can sign in to your workspace, including you. Products are the items you rent or sell; bundles, customers and orders are not limited.",
  },
];

export default function PricingPage() {
  const crumbs = [
    { name: "Home", path: "/" },
    { name: "Pricing", path: "/pricing" },
  ];
  return (
    <>
      <JsonLd data={breadcrumbLd(crumbs)} />
      <AuroraHero className="pb-40">
        <div className="container-x text-center">
          <Reveal className="flex justify-center">
            <Breadcrumbs items={crumbs} />
          </Reveal>
          <Reveal delay={0.05} className="mt-8">
            <Eyebrow dark>Pricing</Eyebrow>
          </Reveal>
          <Reveal delay={0.1}>
            <h1 className="mx-auto mt-6 max-w-3xl text-[2.5rem] leading-[1.04] font-extrabold tracking-[-0.03em] sm:text-6xl">
              Simple plans that <span className="text-gradient-light">grow with you</span>
            </h1>
          </Reveal>
          <Reveal delay={0.16}>
            <p className="mx-auto mt-6 max-w-2xl text-lg leading-8 text-white/75">
              Every plan includes bookings, inventory, customers, quotes, contracts, invoices and the mobile app. Choose by team size, number of
              products and whether you take bookings online.
            </p>
          </Reveal>
        </div>
      </AuroraHero>
      <section className="container-x relative z-10 -mt-28 pb-16" aria-label="Plans">
        <PricingPlans />
      </section>
      <FaqSection faqs={faqs} title="Pricing questions" />
      <CtaBand />
    </>
  );
}
