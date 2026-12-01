import { useRegistryUsage } from "@/components/app/admin/scenario-revisions";
import { formatBytes } from "@/components/app/lib/format";
import { Section } from "@/components/app/patterns/Section";

/** What Heliopolis stores, read live from the registry; platform admins only. */
export function RegistryStorage() {
  const usage = useRegistryUsage(true);
  const images = Object.values(usage.data?.images ?? {});
  return (
    <Section
      variant="flat"
      density="compact"
      title="Image registry"
      description="Machine images in Heliopolis. A layer that several images share counts in each image."
      bodyClassName="grid grid-cols-2 gap-4 border-t pt-4 sm:grid-cols-4"
    >
      {usage.error ? (
        <p className="col-span-full text-sm text-destructive">
          {usage.error instanceof Error ? usage.error.message : "Failed to load registry usage"}
        </p>
      ) : usage.isPending ? (
        <p className="col-span-full text-metadata">Reading the registry…</p>
      ) : usage.data === null ? (
        <p className="col-span-full text-metadata">Machine images are not in Heliopolis.</p>
      ) : (
        <>
          <Stat label="Stored" value={formatBytes(usage.data.stored)} />
          <Stat label="Kept images" value={String(images.length)} />
          <Stat label="Largest image" value={images.length ? formatBytes(Math.max(...images)) : "—"} />
        </>
      )}
    </Section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-label">{label}</p>
      <p className="mt-1 text-section-title tabular-nums">{value}</p>
    </div>
  );
}
