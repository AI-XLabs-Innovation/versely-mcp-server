// Claude's connector directory: the tools served on /mcp/claude (the `claude`
// profile) and the wording a few of them get there.
//
// Why it exists. Anthropic's directory policy rules out software that uses AI
// models to generate images, video or audio, and every listing confirms that
// its MCP server does none of that and moves no money on the user's behalf.
// Most of Versely is media generation, so Claude's directory lists a narrower
// server: research (the viral-post library, trending sounds, post breakdowns),
// scripts and voice profiles, brands, posting to the user's own connected
// accounts, analytics, and the account and library reads. Nothing here makes,
// edits or restyles an image, video or audio file, and nothing changes a
// subscription or takes a payment. People who want the whole studio in Claude
// add /mcp by hand, which serves the full profile.
//
// Rules for this list:
//   - every tool here is also in the openai profile (assertPolicyCoverage), so
//     a ChatGPT token sent to /mcp/claude is only ever narrowed (profiles.ts);
//   - a description served here names only tools served here (the smoke test
//     checks), which is what CLAUDE_DESCRIPTIONS is for;
//   - a tool here may only call API paths owned by the scopes this endpoint
//     asks for (CLAUDE_OAUTH_SCOPES in _security.ts) or by none: the backend
//     refuses the rest for a token signed in through /mcp/claude;
//   - adding a tool here lists it in Claude's directory without a new review:
//     check first that it generates no media and moves no money.

export const CLAUDE_TOOLS: ReadonlySet<string> = new Set([
  // Account and library (reads; no plan changes, checkout or billing links)
  "versely_get_me",
  "versely_get_credits",
  "versely_get_subscription",
  "versely_list_credit_history",
  "versely_list_purchases",
  "versely_list_user_media",
  "versely_delete_generation",
  "versely_upload_media",

  // Research: Versely's viral-post library, trending sounds, public posts and breakdowns
  "versely_list_inspiration_niches",
  "versely_find_inspiration",
  "versely_get_inspiration_post",
  "versely_list_trending_sounds",
  "versely_search_social_posts",
  "versely_get_social_post_info",
  "versely_analyze_post",
  "versely_get_post_analysis",
  "versely_list_post_analyses",
  "versely_list_hook_library",
  "versely_save_hook",
  "versely_list_saved_hooks",
  "versely_unsave_hook",

  // Scripts the user films themselves, and how they talk on camera
  "versely_write_script",
  "versely_get_script",
  "versely_list_scripts",
  "versely_update_script",
  "versely_delete_script",
  "versely_get_voice_profile",
  "versely_build_voice_profile",
  "versely_delete_voice_profile",

  // Brands
  "versely_analyze_brand",
  "versely_list_brands",
  "versely_get_brand",
  "versely_update_brand",
  "versely_set_default_brand",
  "versely_archive_brand",

  // Posting to the user's own connected accounts
  "versely_get_social_auth_url",
  "versely_list_social_accounts",
  "versely_refresh_social_accounts",
  "versely_disconnect_social_account",
  "versely_get_posting_plan",
  "versely_preview_post",
  "versely_publish_post",
  "versely_list_posts",
  "versely_get_post",
  "versely_update_post",
  "versely_delete_post",

  // Analytics of the user's published posts
  "versely_get_social_analytics_overview",
  "versely_get_post_analytics",
  "versely_refresh_post_analytics",
  "versely_get_post_analytics_history",
]);

/**
 * Enum inputs narrowed on /mcp/claude (advertised and enforced). Listing
 * slideshows and UGC calls API paths owned by the slideshow and ugc scopes,
 * which this endpoint doesn't ask for (CLAUDE_OAUTH_SCOPES in _security.ts),
 * so the library here is images, videos, audio and music, and deleting takes
 * the same kinds of item the listing shows.
 */
export const CLAUDE_ENUM_LIMITS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  versely_list_user_media: { type: ["images", "videos", "audios", "music"] },
  versely_delete_generation: { type: ["image", "video", "audio", "music", "image-row", "video-row"] },
};

/**
 * Descriptions served on /mcp/claude in place of the tool's own: the ones
 * whose own wording sends the model to a tool this endpoint doesn't serve, or
 * reads as if the library were made here.
 */
export const CLAUDE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  versely_list_user_media:
    "List the media in the user's Versely library of one type (images, videos, audios or music), newest first, " +
    "paginated. Use it to find what the user wants to post with versely_publish_post.",
  versely_delete_generation:
    "Delete an item from the user's Versely library by ID. The plain types delete the media itself; the '-row' " +
    "variants delete its parent record - use those to clear a failed or pending item that has no file.",
  versely_upload_media:
    "Store a photo, video or audio file of the user's own in their Versely library and get back its URL, so " +
    "versely_publish_post can post it. FREE. Limits: photos 30 MB, videos 200 MB, audio 60 MB (jpg, png, webp, " +
    "gif, heic, mp4, mov, webm, mp3, wav, m4a). The file stays private to the user's account. Only store files the " +
    "user provided themselves. Pass a direct https link to the file as `url`.",
  versely_find_inspiration:
    "Find viral posts to learn from in Versely's inspiration library. Outliers are posts that got far more views " +
    "than the account has followers (e.g. '65× more views than followers') - the proven ideas. Filter by niche, " +
    "type (slideshow or video), product medium, small creators, or words. Break one down with " +
    "versely_analyze_post, or turn it into a script the user films with versely_write_script. Free.",
  versely_list_trending_sounds:
    "The sounds behind the outliers right now, ranked: how many outlier posts use each, total views, niches, " +
    "sample hooks, the vibe (genre, mood, energy, BPM), and a royalty-free Versely music bed that matches it " +
    "(`bed.url`), which is safe to use under the user's slideshows and videos. Free.",
  versely_list_hook_library:
    "Ready-made hook clips in Versely's hook library, each with a suggested opening line; with brand_id or brief " +
    "the lines are picked and rewritten for that brand. Save the ones the user likes with versely_save_hook. Free.",
  versely_analyze_brand:
    "Read a brand from a link - its website, a product page, a social profile or a post - and save it to the " +
    "user's Versely brands: name, what it does, products, audience, voice, content angles, logo and colours. " +
    "Returns its brand_id; versely_write_script follows the user's default brand (versely_set_default_brand). A " +
    "link to a brand already saved updates it. Takes up to a minute. Show the user a short summary and anything " +
    "marked uncertain, and let them correct it (versely_update_brand).",
};
