import type { APIRoute } from "astro";
import { workshopBundleRequest } from "@/lib/workshop";

export const prerender = false;

export const POST: APIRoute = ({ request }) => workshopBundleRequest(request);
