-- Both follow the public filter: only active designs.
create or replace function get_random_design()
returns setof designs
language sql
as $$
select * from designs
where active
order by random()
    limit 1;
$$;

create or replace function get_random_designs()
returns setof designs
language sql
as $$
select * from designs
where active
order by random()
    limit 3;
$$;-- Invoker privileges, callable only by the service role. Raising an error rolls back
-- every change, including a newly created or adopted design.
-- An inlinable, caller-privileged collection filter for paginated PostgREST reads.
CREATE OR REPLACE FUNCTION public.get_collection_designs(collection_title text)
RETURNS SETOF public.designs
LANGUAGE sql STABLE SECURITY INVOKER
AS $$
  SELECT d.* FROM public.designs AS d
  WHERE d.active = true AND EXISTS (
    SELECT 1 FROM public.design_collections AS dc
    JOIN public.collections AS c ON c.id = dc."collectionId"
    WHERE dc."designId" = d.id AND c.title = collection_title
  );
$$;
REVOKE ALL ON FUNCTION public.get_collection_designs(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_collection_designs(text) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ingest_design_listing(payload JSONB, slug_base TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY INVOKER SET search_path = public
AS $$
DECLARE
  d JSONB := payload->'design';
  l JSONB := payload->'listing';
  hash_id UUID;
  source_id UUID;
  target public.designs%ROWTYPE;
  entry public.design_listings%ROWTYPE;
  bridge_ids UUID[];
  platform_name TEXT := l->>'platform';
  work_id TEXT := l->>'externalId';
  is_new_design BOOLEAN := false;
  is_new_listing BOOLEAN;
  chosen_slug TEXT := slug_base;
  suffix INTEGER := 2;
  props_value JSONB;
  mockup RECORD;
  collection_title TEXT;
  collection_ids UUID[];
  curated JSONB;
  constraint_name TEXT;
BEGIN
  -- A short ingest serializes with catalog writes (including scraper inserts),
  -- covering missing-row identity checks and slug allocation as well as updates.
  LOCK TABLE public.designs, public.design_listings IN SHARE ROW EXCLUSIVE MODE;
  SELECT id INTO hash_id FROM public.designs WHERE sha256 = d->>'sha256';
  SELECT id INTO source_id FROM public.designs WHERE "sourceImageId" = (d->>'sourceImageId')::BIGINT;
  IF hash_id IS NOT NULL AND source_id IS NOT NULL AND hash_id <> source_id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'sha256 and sourceImageId identify different designs',
      DETAIL = jsonb_build_object('sha256DesignId', hash_id, 'sourceImageIdDesignId', source_id)::TEXT;
  END IF;
  SELECT * INTO target FROM public.designs WHERE id = coalesce(hash_id, source_id);
  IF target.id IS NULL AND platform_name = 'redbubble' THEN
    SELECT * INTO target FROM public.designs WHERE "externalId" = work_id::BIGINT;
  ELSIF target.id IS NULL AND platform_name = 'teepublic' THEN
    SELECT array_agg(id) INTO bridge_ids FROM public.designs WHERE props->>'teepublicId' = work_id;
    IF cardinality(bridge_ids) > 1 THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'TeePublic legacy ID identifies multiple designs';
    END IF;
    SELECT * INTO target FROM public.designs WHERE id = bridge_ids[1];
  END IF;
  IF target.id IS NOT NULL AND (
    (target.sha256 IS NOT NULL AND target.sha256 <> d->>'sha256') OR
    (target."sourceImageId" IS NOT NULL AND target."sourceImageId" <> (d->>'sourceImageId')::BIGINT)
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'Existing design has a different source identity',
      DETAIL = jsonb_build_object('designId', target.id)::TEXT;
  END IF;
  IF target.id IS NULL THEN
    WHILE EXISTS (SELECT FROM public.designs WHERE slug = chosen_slug) LOOP
      chosen_slug := slug_base || '-' || suffix;
      suffix := suffix + 1;
    END LOOP;
    INSERT INTO public.designs (title, slug, description, keywords, "backgroundColor", source, sha256, "sourceImageId", "externalId", "cdnImage")
    VALUES (d->>'title', chosen_slug, coalesce(d->>'description', ''),
      coalesce((SELECT string_agg(value, ',') FROM jsonb_array_elements_text(d->'tags')), ''),
      coalesce(d->>'backgroundColor', '#FFFFFF'), 'pod-studio', d->>'sha256', (d->>'sourceImageId')::BIGINT,
      CASE WHEN platform_name = 'redbubble' THEN work_id::BIGINT END, d->'cdnImage')
    RETURNING * INTO target;
    is_new_design := true;
  END IF;

  SELECT * INTO entry FROM public.design_listings WHERE platform = platform_name AND "externalId" = work_id;
  is_new_listing := entry.id IS NULL;
  IF entry.id IS NOT NULL AND entry."designId" <> target.id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'Listing belongs to another design',
      DETAIL = jsonb_build_object('designId', target.id, 'listingDesignId', entry."designId")::TEXT;
  END IF;
  IF EXISTS (SELECT FROM public.design_listings WHERE "designId" = target.id AND platform = platform_name
      AND account = l->>'account' AND "externalId" <> work_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'Account already has a different listing for this design';
  END IF;
  IF platform_name = 'redbubble' AND EXISTS (SELECT FROM public.designs WHERE "externalId" = work_id::BIGINT AND id <> target.id) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'Redbubble work belongs to another legacy design';
  END IF;

  INSERT INTO public.design_listings ("designId", platform, account, "externalId", url, title, description, tags, "thumbnailUrl", "publishedAt", extra)
  VALUES (target.id, platform_name, l->>'account', work_id, l->>'url', l->>'title', l->>'description',
    l->'tags', l->>'thumbnailUrl', coalesce((l->>'publishedAt')::TIMESTAMPTZ, now()), l->'extra')
  ON CONFLICT (platform, "externalId") DO UPDATE SET
    account = EXCLUDED.account, url = EXCLUDED.url,
    title = CASE WHEN l ? 'title' THEN EXCLUDED.title ELSE design_listings.title END,
    description = CASE WHEN l ? 'description' THEN EXCLUDED.description ELSE design_listings.description END,
    tags = CASE WHEN l ? 'tags' THEN EXCLUDED.tags ELSE design_listings.tags END,
    "thumbnailUrl" = CASE WHEN l ? 'thumbnailUrl' THEN EXCLUDED."thumbnailUrl" ELSE design_listings."thumbnailUrl" END,
    "publishedAt" = CASE WHEN l ? 'publishedAt' THEN EXCLUDED."publishedAt" ELSE design_listings."publishedAt" END,
    extra = CASE WHEN l ? 'extra' THEN EXCLUDED.extra ELSE design_listings.extra END,
    "updatedAt" = now()
  RETURNING * INTO entry;

  props_value := coalesce(target.props::JSONB, '{}'::JSONB);
  IF platform_name = 'redbubble' THEN
    -- Each extra.mockup* fills its props key only while that key is empty; stored values win.
    FOR mockup IN SELECT * FROM (VALUES ('mockupTshirt', 'mockup_tshirt'), ('mockupHat', 'mockup_hat'),
      ('mockupMug', 'mockup_mug'), ('mockupMousepad', 'mockup_mousepad')) AS m(extra_key, prop_key) LOOP
      IF l->'extra' ? mockup.extra_key AND coalesce(props_value->>mockup.prop_key, '') = '' THEN
        props_value := props_value || jsonb_build_object(mockup.prop_key, l->'extra'->>mockup.extra_key);
      END IF;
    END LOOP;
  ELSIF platform_name = 'teepublic' THEN
    props_value := props_value || jsonb_build_object('teepublicLink', l->>'url', 'teepublicId', work_id);
  END IF;
  IF jsonb_array_length(coalesce(d->'collections', '[]'::JSONB)) > 0 THEN
    curated := CASE WHEN jsonb_typeof(props_value->'curatedCollections') = 'array'
      THEN props_value->'curatedCollections' ELSE '[]'::JSONB END;
    FOR collection_title IN SELECT value FROM jsonb_array_elements_text(d->'collections') LOOP
      SELECT array_agg(id) INTO collection_ids FROM public.collections WHERE title = collection_title;
      IF coalesce(cardinality(collection_ids), 0) = 0 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Unknown ingest collection: ' || collection_title;
      END IF;
      IF NOT curated @> jsonb_build_array(collection_title) THEN curated := curated || jsonb_build_array(collection_title); END IF;
      INSERT INTO public.design_collections ("designId", "collectionId") SELECT target.id, unnest(collection_ids)
        ON CONFLICT ("designId", "collectionId") DO NOTHING;
    END LOOP;
    props_value := props_value || jsonb_build_object('curatedCollections', curated);
  END IF;
  UPDATE public.designs SET
    sha256 = coalesce(sha256, d->>'sha256'), "sourceImageId" = coalesce("sourceImageId", (d->>'sourceImageId')::BIGINT),
    source = coalesce(source, 'pod-studio'),
    description = coalesce(description, d->>'description'),
    keywords = coalesce(keywords, (SELECT string_agg(value, ',') FROM jsonb_array_elements_text(d->'tags'))),
    "backgroundColor" = coalesce("backgroundColor", d->>'backgroundColor'),
    "externalId" = CASE WHEN platform_name = 'redbubble' THEN coalesce("externalId", work_id::BIGINT) ELSE "externalId" END,
    "externalLink" = CASE WHEN platform_name = 'redbubble' THEN 'https://www.redbubble.com/shop/ap/' || work_id ELSE "externalLink" END,
    -- A present cdnImage overwrites (e.g. a higher version); an absent one keeps the
    -- stored value. There is no way to clear the column through the API.
    "cdnImage" = CASE WHEN d ? 'cdnImage' THEN d->'cdnImage' ELSE "cdnImage" END,
    collection = CASE WHEN coalesce(trim(collection), '') IN ('', 'no_collection')
      THEN coalesce(d->'collections'->>0, collection) ELSE collection END,
    props = props_value::JSON, "updatedAt" = now()
  WHERE id = target.id RETURNING * INTO target;

  RETURN jsonb_build_object(
    'design', jsonb_build_object('id', target.id, 'slug', target.slug, 'title', target.title,
      'externalId', target."externalId", 'sha256', target.sha256, 'sourceImageId', target."sourceImageId",
      'cdnImage', target."cdnImage"),
    'listing', to_jsonb(entry) - 'designId' - 'description' - 'createdAt' - 'updatedAt',
    'created', jsonb_build_object('design', is_new_design, 'listing', is_new_listing));
EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS constraint_name = CONSTRAINT_NAME;
  RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'Unique identity, title, or listing conflict',
    DETAIL = jsonb_build_object('constraint', constraint_name)::TEXT;
END;
$$;
REVOKE ALL ON FUNCTION public.ingest_design_listing(JSONB, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_design_listing(JSONB, TEXT) TO service_role;

-- PUT /api/v1/designs/cdn-image: writes designs."cdnImage" (the pod-uploader mockup array) for up to
-- 100 designs in one transaction. Each item is {sha256?, sourceImageId?, redbubbleId?, cdnImage};
-- redbubbleId matches designs."externalId". Returns one result per item, in order:
-- {index, status: 'updated'|'not_found'|'conflict', designId?, cdnImage?, message?}.
-- Per-item failures never abort the batch. The column is overwritten; a NULL sha256 /
-- "sourceImageId" is filled from the item (coalesce, as ingest does); nothing else changes
-- except "updatedAt". Shape validation (1-8 mockups, key/kind/ints) is the route's job; the function
-- only checks identities and that the keys address the resolved design's sha256.
-- Invoker privileges, callable only by the service role. Existing installs get it from migration 008.
CREATE OR REPLACE FUNCTION public.set_design_cdn_image(items JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY INVOKER SET search_path = public
AS $
DECLARE
  item JSONB;
  idx INTEGER;
  hash_id UUID;
  source_id UUID;
  rb_id UUID;
  ids UUID[];
  target public.designs%ROWTYPE;
  results JSONB := '[]'::JSONB;
  expected_prefix TEXT;
BEGIN
  FOR item, idx IN SELECT value, (ordinality - 1)::INTEGER FROM jsonb_array_elements(items) WITH ORDINALITY LOOP
    hash_id := NULL; source_id := NULL; rb_id := NULL;
    IF item ? 'sha256' THEN
      SELECT id INTO hash_id FROM public.designs WHERE sha256 = item->>'sha256';
    END IF;
    IF item ? 'sourceImageId' THEN
      SELECT id INTO source_id FROM public.designs WHERE "sourceImageId" = (item->>'sourceImageId')::BIGINT;
    END IF;
    IF item ? 'redbubbleId' THEN
      SELECT id INTO rb_id FROM public.designs WHERE "externalId" = (item->>'redbubbleId')::BIGINT;
    END IF;
    SELECT array_agg(DISTINCT candidate) INTO ids FROM unnest(ARRAY[hash_id, source_id, rb_id]) AS u(candidate) WHERE candidate IS NOT NULL;

    IF ids IS NULL THEN
      results := results || jsonb_build_object('index', idx, 'status', 'not_found');
      CONTINUE;
    ELSIF cardinality(ids) > 1 THEN
      results := results || jsonb_build_object('index', idx, 'status', 'conflict',
        'message', 'The identifiers resolve to different designs');
      CONTINUE;
    END IF;

    SELECT * INTO target FROM public.designs WHERE id = ids[1] FOR UPDATE;
    expected_prefix := left(coalesce(target.sha256, item->>'sha256'), 16);
    IF item ? 'sha256' AND target.sha256 IS NOT NULL AND target.sha256 <> item->>'sha256' THEN
      results := results || jsonb_build_object('index', idx, 'status', 'conflict', 'designId', target.id,
        'message', 'The design has a different sha256');
    ELSIF item ? 'sourceImageId' AND target."sourceImageId" IS NOT NULL
        AND target."sourceImageId" <> (item->>'sourceImageId')::BIGINT THEN
      results := results || jsonb_build_object('index', idx, 'status', 'conflict', 'designId', target.id,
        'message', 'The design has a different sourceImageId');
    ELSIF expected_prefix IS NOT NULL AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(item->'cdnImage') AS m
        WHERE split_part(m->>'key', '/', 2) <> expected_prefix) THEN
      results := results || jsonb_build_object('index', idx, 'status', 'conflict', 'designId', target.id,
        'message', 'The cdnImage keys do not address this design''s sha256');
    ELSE
      UPDATE public.designs SET
        "cdnImage" = item->'cdnImage',
        sha256 = coalesce(sha256, item->>'sha256'),
        "sourceImageId" = coalesce("sourceImageId", (item->>'sourceImageId')::BIGINT),
        "updatedAt" = now()
      WHERE id = target.id RETURNING * INTO target;
      results := results || jsonb_build_object('index', idx, 'status', 'updated', 'designId', target.id,
        'cdnImage', target."cdnImage");
    END IF;
  END LOOP;
  RETURN results;
END;
$;
REVOKE ALL ON FUNCTION public.set_design_cdn_image(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_design_cdn_image(JSONB) TO service_role;

-- Invoker privileges, callable only by the service role. Records one scheduled,
-- published or removed post per (channel, externalId); never relinks a post to another
-- design. Status moves forward only: scheduled -> published | removed, published -> removed.
CREATE OR REPLACE FUNCTION public.upsert_design_social_post(payload JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY INVOKER SET search_path = public
AS $$
DECLARE
  d JSONB := payload->'design';
  p JSONB := payload->'post';
  channel_name TEXT := p->>'channel';
  post_id TEXT := p->>'externalId';
  hash_id UUID;
  source_id UUID;
  other_id UUID;
  target public.designs%ROWTYPE;
  entry public.design_social_posts%ROWTYPE;
  is_new BOOLEAN;
  constraint_name TEXT;
BEGIN
  -- Same-post calls serialize on the post identity; same-design calls on the design row.
  PERFORM pg_advisory_xact_lock(hashtextextended(channel_name || ':' || post_id, 0));
  SELECT id INTO hash_id FROM public.designs WHERE sha256 = d->>'sha256';
  SELECT id INTO source_id FROM public.designs WHERE "sourceImageId" = (d->>'sourceImageId')::BIGINT;
  IF hash_id IS NOT NULL AND source_id IS NOT NULL AND hash_id <> source_id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'sha256 and sourceImageId identify different designs',
      DETAIL = jsonb_build_object('sha256DesignId', hash_id, 'sourceImageIdDesignId', source_id)::TEXT;
  END IF;
  SELECT * INTO target FROM public.designs WHERE id = coalesce(hash_id, source_id) FOR UPDATE;
  IF target.id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Design not found';
  END IF;

  SELECT * INTO entry FROM public.design_social_posts WHERE channel = channel_name AND "externalId" = post_id;
  is_new := entry.id IS NULL;
  IF NOT is_new AND entry."designId" <> target.id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'Post belongs to another design',
      DETAIL = jsonb_build_object('designId', target.id, 'postDesignId', entry."designId", 'postId', entry.id)::TEXT;
  END IF;
  IF entry.status = 'removed' AND p->>'status' = 'published' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'A removed post cannot be published again',
      DETAIL = jsonb_build_object('postId', entry.id)::TEXT;
  END IF;
  IF entry.status IN ('published', 'removed') AND p->>'status' = 'scheduled' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'Post cannot be scheduled again once it is ' || entry.status,
      DETAIL = jsonb_build_object('postId', entry.id)::TEXT;
  END IF;
  SELECT id INTO other_id FROM public.design_social_posts WHERE "designId" = target.id AND channel = channel_name
    AND account = p->>'account' AND variant = p->>'variant' AND "externalId" <> post_id;
  IF other_id IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'Account already has a different post for this design and variant',
      DETAIL = jsonb_build_object('designId', target.id, 'postId', other_id)::TEXT;
  END IF;

  IF is_new THEN
    INSERT INTO public.design_social_posts ("designId", channel, account, variant, "externalId", url, "linkUrl", title,
      caption, hashtags, "imageUrl", board, status, "publishedAt", "removedAt", extra)
    VALUES (target.id, channel_name, p->>'account', p->>'variant', post_id, p->>'url', p->>'linkUrl', p->>'title',
      p->>'caption', nullif(p->'hashtags', 'null'::JSONB), p->>'imageUrl', p->>'board', p->>'status',
      (p->>'publishedAt')::TIMESTAMPTZ,
      CASE WHEN p->>'status' = 'removed' THEN (p->>'removedAt')::TIMESTAMPTZ ELSE NULL END,
      nullif(p->'extra', 'null'::JSONB))
    RETURNING * INTO entry;
  ELSE
    UPDATE public.design_social_posts SET
      account = p->>'account', variant = p->>'variant', url = p->>'url', status = p->>'status',
      "publishedAt" = (p->>'publishedAt')::TIMESTAMPTZ,
      "linkUrl" = CASE WHEN p ? 'linkUrl' THEN p->>'linkUrl' ELSE "linkUrl" END,
      title = CASE WHEN p ? 'title' THEN p->>'title' ELSE title END,
      caption = CASE WHEN p ? 'caption' THEN p->>'caption' ELSE caption END,
      hashtags = CASE WHEN p ? 'hashtags' THEN nullif(p->'hashtags', 'null'::JSONB) ELSE hashtags END,
      "imageUrl" = CASE WHEN p ? 'imageUrl' THEN p->>'imageUrl' ELSE "imageUrl" END,
      board = CASE WHEN p ? 'board' THEN p->>'board' ELSE board END,
      "removedAt" = CASE WHEN p->>'status' <> 'removed' THEN NULL
        WHEN p ? 'removedAt' THEN (p->>'removedAt')::TIMESTAMPTZ ELSE "removedAt" END,
      extra = CASE WHEN p ? 'extra' THEN nullif(p->'extra', 'null'::JSONB) ELSE extra END,
      "updatedAt" = now()
    WHERE id = entry.id
    RETURNING * INTO entry;
  END IF;

  RETURN jsonb_build_object(
    'design', jsonb_build_object('id', target.id, 'slug', target.slug, 'title', target.title,
      'sha256', target.sha256, 'sourceImageId', target."sourceImageId"),
    'post', to_jsonb(entry),
    'created', is_new);
EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS constraint_name = CONSTRAINT_NAME;
  RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'Social post identity conflict',
    DETAIL = jsonb_build_object('constraint', constraint_name)::TEXT;
END;
$$;
REVOKE ALL ON FUNCTION public.upsert_design_social_post(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_design_social_post(JSONB) TO service_role;

-- Hard-deletes one mark, addressed by {"id"} or by {"channel", "externalId"}; for marks
-- recorded by mistake (a post taken down on the platform is status 'removed' instead).
-- Returns {"post": <deleted row>}, or {"post": null} when nothing matched.
CREATE OR REPLACE FUNCTION public.delete_design_social_post(identity JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY INVOKER SET search_path = public
AS $$
DECLARE
  entry public.design_social_posts%ROWTYPE;
BEGIN
  DELETE FROM public.design_social_posts
  WHERE CASE WHEN identity ? 'id' THEN id = (identity->>'id')::UUID
    ELSE channel = identity->>'channel' AND "externalId" = identity->>'externalId' END
  RETURNING * INTO entry;
  RETURN jsonb_build_object('post', CASE WHEN entry.id IS NULL THEN NULL ELSE to_jsonb(entry) END);
END;
$$;
REVOKE ALL ON FUNCTION public.delete_design_social_post(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_design_social_post(JSONB) TO service_role;

-- Filters: sha256, sourceImageId, channel, account, status, since/until (on publishedAt),
-- q (case-insensitive substring of post title/caption or design title), page, limit.
CREATE OR REPLACE FUNCTION public.list_design_social_posts(filters JSONB)
RETURNS JSONB LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public
AS $$
  WITH params AS (
    SELECT greatest(coalesce((filters->>'page')::INTEGER, 1), 1) AS page_number,
      least(greatest(coalesce((filters->>'limit')::INTEGER, 50), 1), 200) AS page_size,
      '%' || replace(replace(replace(filters->>'q', '\', '\\'), '%', '\%'), '_', '\_') || '%' AS pattern
  ), matched AS (
    SELECT p AS post, d.id AS design_id, d.slug, d.title AS design_title
    FROM public.design_social_posts p JOIN public.designs d ON d.id = p."designId", params
    WHERE (filters->>'sha256' IS NULL OR d.sha256 = filters->>'sha256')
      AND (filters->>'sourceImageId' IS NULL OR d."sourceImageId" = (filters->>'sourceImageId')::BIGINT)
      AND (filters->>'channel' IS NULL OR p.channel = filters->>'channel')
      AND (filters->>'account' IS NULL OR p.account = filters->>'account')
      AND (filters->>'status' IS NULL OR p.status = filters->>'status')
      AND (filters->>'since' IS NULL OR p."publishedAt" >= (filters->>'since')::TIMESTAMPTZ)
      AND (filters->>'until' IS NULL OR p."publishedAt" <= (filters->>'until')::TIMESTAMPTZ)
      AND (filters->>'q' IS NULL OR p.title ILIKE params.pattern ESCAPE '\'
        OR p.caption ILIKE params.pattern ESCAPE '\' OR d.title ILIKE params.pattern ESCAPE '\')
  ), paged AS (
    SELECT * FROM matched, params
    ORDER BY (post)."publishedAt" DESC, (post).id DESC
    LIMIT (SELECT page_size FROM params) OFFSET (SELECT (page_number - 1) * page_size FROM params)
  )
  SELECT jsonb_build_object(
    'data', coalesce((SELECT jsonb_agg(jsonb_build_object('post', to_jsonb(post),
        'design', jsonb_build_object('id', design_id, 'slug', slug, 'title', design_title))
      ORDER BY (post)."publishedAt" DESC, (post).id DESC) FROM paged), '[]'::JSONB),
    'total', (SELECT count(*) FROM matched));
$$;
REVOKE ALL ON FUNCTION public.list_design_social_posts(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_design_social_posts(JSONB) TO service_role;

-- Post counts per channel/account/status, optionally limited to a publishedAt window.
CREATE OR REPLACE FUNCTION public.summarize_design_social_posts(filters JSONB)
RETURNS JSONB LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public
AS $$
  SELECT jsonb_build_object('data', coalesce(jsonb_agg(jsonb_build_object(
      'channel', channel, 'account', account, 'status', status, 'count', total)
    ORDER BY channel, account, status), '[]'::JSONB))
  FROM (
    SELECT channel, account, status, count(*) AS total FROM public.design_social_posts
    WHERE (filters->>'since' IS NULL OR "publishedAt" >= (filters->>'since')::TIMESTAMPTZ)
      AND (filters->>'until' IS NULL OR "publishedAt" <= (filters->>'until')::TIMESTAMPTZ)
    GROUP BY channel, account, status
  ) counts;
$$;
REVOKE ALL ON FUNCTION public.summarize_design_social_posts(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.summarize_design_social_posts(JSONB) TO service_role;

-- Row lock makes the first assignment win. Neither metadata nor updatedAt changes.
CREATE OR REPLACE FUNCTION public.set_design_pinterest_image(write JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE stored JSONB; result JSONB; state TEXT;
BEGIN
  SELECT "pinterestImage" INTO stored FROM public.designs
    WHERE id = (write->>'designId')::UUID AND active = TRUE FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','not_found','pinterestImage',NULL); END IF;
  result := stored;
  IF write->>'operation' = 'assign' THEN
    IF stored IS NULL THEN
      result := jsonb_build_object('assignment',write->'assignment','asset',NULL); state := 'created';
    ELSIF stored->'assignment' = write->'assignment' THEN state := 'unchanged';
    ELSE state := 'conflict'; END IF;
  ELSIF write->>'operation' = 'ready' AND stored->'assignment'->>'hash' = write->>'assignmentHash' THEN
    IF stored->'asset' IS NULL OR stored->'asset' = 'null'::JSONB THEN
      result := jsonb_set(stored,'{asset}',write->'asset'); state := 'ready';
    ELSIF stored->'asset' = write->'asset' THEN state := 'unchanged';
    ELSE state := 'conflict'; END IF;
  ELSE state := 'conflict'; END IF;
  IF state IN ('created','ready') THEN
    UPDATE public.designs SET "pinterestImage" = result WHERE id = (write->>'designId')::UUID;
  END IF;
  RETURN jsonb_build_object('status',state,'pinterestImage',result);
END;
$$;
REVOKE ALL ON FUNCTION public.set_design_pinterest_image(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_design_pinterest_image(JSONB) TO service_role;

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
