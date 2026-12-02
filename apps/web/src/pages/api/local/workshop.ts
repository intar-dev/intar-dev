import type { APIRoute } from "astro";
import { workshopBundleRequest } from "@/lib/workshop";

export const prerender = false;

export const GET: APIRoute = ({ request }) => workshopBundleRequest(request);
