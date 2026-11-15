BEGIN;

-- Keep the existing ingest contract; the website uses this transactional wrapper
-- to distinguish retries from changes without a racy before/after HTTP lookup.
CREATE OR REPLACE FUNCTION public.ingest_design_listing_with_changes(payload JSONB, slug_base TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY INVOKER SET search_path = public
AS $$
DECLARE
  previous_design public.designs%ROWTYPE;
  saved_design public.designs%ROWTYPE;
  previous_listing public.design_listings%ROWTYPE;
  saved_listing public.design_listings%ROWTYPE;
  old_collections JSONB;
  new_collections JSONB;
  result JSONB;
BEGIN
  LOCK TABLE public.designs, public.design_listings IN SHARE ROW EXCLUSIVE MODE;
  -- The underlying ingest validates conflicting identities and rolls back.
  SELECT * INTO previous_design FROM public.designs
  WHERE sha256 = payload->'design'->>'sha256'
    OR "sourceImageId" = (payload->'design'->>'sourceImageId')::BIGINT
  ORDER BY CASE WHEN sha256 = payload->'design'->>'sha256' THEN 0 ELSE 1 END
  LIMIT 1;
  IF previous_design.id IS NULL AND payload->'listing'->>'platform' = 'redbubble' THEN
    SELECT * INTO previous_design FROM public.designs
    WHERE "externalId"::TEXT = payload->'listing'->>'externalId';
  ELSIF previous_design.id IS NULL AND payload->'listing'->>'platform' = 'teepublic' THEN
    SELECT * INTO previous_design FROM public.designs
    WHERE props->>'teepublicId' = payload->'listing'->>'externalId' LIMIT 1;
  END IF;
  SELECT * INTO previous_listing FROM public.design_listings
  WHERE platform = payload->'listing'->>'platform' AND "externalId" = payload->'listing'->>'externalId';
  SELECT coalesce(jsonb_agg(DISTINCT c.title ORDER BY c.title), '[]'::JSONB) INTO old_collections
  FROM public.design_collections dc JOIN public.collections c ON c.id = dc."collectionId"
  WHERE dc."designId" = previous_design.id;

  result := public.ingest_design_listing(payload, slug_base);
  SELECT * INTO saved_design FROM public.designs WHERE id = (result->'design'->>'id')::UUID;
  SELECT * INTO saved_listing FROM public.design_listings WHERE id = (result->'listing'->>'id')::UUID;
  SELECT coalesce(jsonb_agg(DISTINCT c.title ORDER BY c.title), '[]'::JSONB) INTO new_collections
  FROM public.design_collections dc JOIN public.collections c ON c.id = dc."collectionId"
  WHERE dc."designId" = saved_design.id;

  -- Legacy image URLs use updatedAt as a version. A retry must not change it.
  IF previous_design.id IS NOT NULL
    AND (to_jsonb(previous_design) - 'updatedAt') = (to_jsonb(saved_design) - 'updatedAt')
    AND old_collections = new_collections THEN
    UPDATE public.designs SET "updatedAt" = previous_design."updatedAt" WHERE id = saved_design.id;
    saved_design."updatedAt" := previous_design."updatedAt";
  END IF;
  IF previous_listing.id IS NOT NULL
    AND (to_jsonb(previous_listing) - 'updatedAt') = (to_jsonb(saved_listing) - 'updatedAt') THEN
    UPDATE public.design_listings SET "updatedAt" = previous_listing."updatedAt" WHERE id = saved_listing.id;
    saved_listing."updatedAt" := previous_listing."updatedAt";
  END IF;

  RETURN result || jsonb_build_object('changes', jsonb_build_object(
    'before', CASE WHEN previous_design.id IS NOT NULL THEN to_jsonb(previous_design) END,
    'after', to_jsonb(saved_design),
    'listingBefore', CASE WHEN previous_listing.id IS NOT NULL THEN to_jsonb(previous_listing) END,
    'listingAfter', to_jsonb(saved_listing),
    'collectionsBefore', old_collections, 'collectionsAfter', new_collections));
END;
$$;
REVOKE ALL ON FUNCTION public.ingest_design_listing_with_changes(JSONB, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_design_listing_with_changes(JSONB, TEXT) TO service_role;

COMMIT;
