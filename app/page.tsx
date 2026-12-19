import type { Metadata } from "next";
import { headers } from "next/headers";
import { baseUrl } from "@/lib/config";
import { isPublicSiteRequest, publicSiteOrigin } from "@/lib/public-site";
import { signupEnabled } from "@/lib/signup";
import { HomeView } from "./home-view";
import { NewsSignup } from "./news-signup";

export const dynamic = "force-dynamic";

type Params = Promise<Record<string, string | string[] | undefined>>;

/** On the public site (CROSSDRIVE_PUBLIC_SITE) the page is canonical there, not on the instance's own address. */
export async function generateMetadata(): Promise<Metadata> {
  const site = publicSiteOrigin();
  if (!site || !isPublicSiteRequest(await headers())) return {};
  return { metadataBase: new URL(site), alternates: { canonical: `${site}/` } };
}

export default async function Home({ searchParams }: { searchParams?: Params }) {
  const site = isPublicSiteRequest(await headers());
  const news = signupEnabled() ? <NewsSignup searchParams={searchParams} /> : null;
  return <HomeView site={site} endpoint={`${baseUrl()}/api/mcp`} news={news} />;
}
