import { DATA } from "@/data/resume";
import { CONFIG } from "@/data/config";
import { getSanityClient } from "@/lib/sanity";
import type { RagDocument } from "@/lib/rag/chunker";

// Eagerly bundle any markdown files dropped in `content/rag/*.md` so the
// Worker can reindex custom FAQs, full resume text, or consulting notes
// without needing filesystem access at runtime.
const customFaqModules = import.meta.glob<string>("/content/rag/*.md", {
  query: "?raw",
  import: "default",
  eager: true,
});

function stripMarkdownLinks(text: string): string {
  return text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
}

function parseFrontmatterTitle(filename: string, raw: string): {
  title: string;
  body: string;
} {
  const headingMatch = raw.match(/^#\s+(.+)$/m);
  if (headingMatch) {
    return { title: headingMatch[1].trim(), body: raw.trim() };
  }
  const slug = filename.split("/").pop()?.replace(/\.md$/i, "") ?? "faq";
  const title = slug
    .split(/[-_]+/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
    .join(" ");
  return { title, body: raw.trim() };
}

/**
 * Build canonical RAG documents from static resume data (`src/data/resume.tsx`)
 * and `content/rag/*.md`.
 */
export function collectStaticDocuments(): RagDocument[] {
  const docs: RagDocument[] = [];

  docs.push({
    sourceType: "resume",
    sourceId: "profile-overview",
    title: `${DATA.name} — Bio & Overview`,
    url: "/#about",
    text: [
      `Name: ${DATA.name}`,
      `Location: ${DATA.location}`,
      `Headline: ${DATA.description}`,
      `Summary: ${stripMarkdownLinks(DATA.summary)}`,
      `Email: ${DATA.contact.email}`,
      `GitHub: ${DATA.contact.social.GitHub.url}`,
      `LinkedIn: ${DATA.contact.social.LinkedIn.url}`,
      `Resume URL: ${DATA.resumeUrl}`,
      CONFIG.contact.calLink
        ? `Scheduling Link: https://cal.com/${CONFIG.contact.calLink}`
        : "",
    ]
      .filter(Boolean)
      .join("\n"),
    metadata: { section: "overview" },
  });

  docs.push({
    sourceType: "resume",
    sourceId: "skills",
    title: `${DATA.name} — Technical Skills`,
    url: "/#skills",
    text: `Core technical skills and tools: ${DATA.skills.map((s) => s.name).join(", ")}.`,
    metadata: { section: "skills", count: DATA.skills.length },
  });

  DATA.work.forEach((job, idx) => {
    const slug = job.company.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    docs.push({
      sourceType: "resume",
      sourceId: `work-${idx}-${slug}`,
      title: `Work Experience — ${job.title} at ${job.company}`,
      url: "/#work",
      text: [
        `Role: ${job.title}`,
        `Company: ${job.company}`,
        `Dates: ${job.start} – ${job.end ?? "Present"}`,
        `Location: ${job.location}`,
        job.href ? `Website: ${job.href}` : "",
        `Details: ${job.description}`,
      ]
        .filter(Boolean)
        .join("\n"),
      metadata: {
        section: "work",
        company: job.company,
        start: job.start,
        end: job.end ?? "Present",
      },
    });
  });

  docs.push({
    sourceType: "resume",
    sourceId: "education-certifications",
    title: `${DATA.name} — Education & Certifications`,
    url: "/#education",
    text: DATA.education
      .map((edu) => {
        const dates =
          edu.start || edu.end
            ? ` (${[edu.start, edu.end].filter(Boolean).join(" – ")})`
            : "";
        return `- ${edu.degree} — ${edu.school}${dates}`;
      })
      .join("\n"),
    metadata: { section: "education" },
  });

  for (const [path, raw] of Object.entries(customFaqModules)) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) continue;
    const filename = path.split("/").pop() ?? path;
    const sourceId = filename.replace(/\.md$/i, "");
    const { title, body } = parseFrontmatterTitle(filename, trimmed);
    docs.push({
      sourceType: "faq",
      sourceId,
      title,
      url: "/contact",
      text: body,
      metadata: { file: filename },
    });
  }

  return docs;
}

const ALL_PROJECTS_QUERY = `
  *[_type == "project" && defined(slug.current) && !(_id in path("drafts.**"))]
  | order(order asc, publishedAt desc) {
    "slug": slug.current,
    title,
    excerpt,
    dates,
    active,
    "technologies": technologies[],
    "skills": skills[],
    githubUrl,
    websiteUrl,
    overview,
    architectureMarkdown
  }
`;

const ALL_POSTS_QUERY = `
  *[_type == "post" && defined(slug.current) && !(_id in path("drafts.**"))]
  | order(publishedAt desc) {
    "slug": slug.current,
    title,
    excerpt,
    publishedAt,
    "tags": tags[],
    bodyMarkdown
  }
`;

type SanityProject = {
  slug: string;
  title?: string;
  excerpt?: string;
  dates?: string;
  active?: boolean;
  technologies?: string[] | null;
  skills?: string[] | null;
  githubUrl?: string | null;
  websiteUrl?: string | null;
  overview?: string;
  architectureMarkdown?: string;
};

type SanityPost = {
  slug: string;
  title?: string;
  excerpt?: string;
  publishedAt?: string;
  tags?: string[] | null;
  bodyMarkdown?: string;
};

/**
 * Fetch every published Sanity project and blog post (no row cap) for RAG
 * indexing. Errors propagate on purpose: a partial snapshot must never be
 * treated as complete, or stale-chunk cleanup would delete indexed content.
 * Throws when Sanity is not configured.
 */
export async function collectSanityDocuments(
  locals: unknown,
): Promise<RagDocument[]> {
  const client = getSanityClient(locals);
  if (!client) {
    throw new Error("Sanity is not configured (SANITY_PROJECT_ID missing).");
  }

  const [projects, posts] = await Promise.all([
    client.fetch<SanityProject[]>(ALL_PROJECTS_QUERY, {}),
    client.fetch<SanityPost[]>(ALL_POSTS_QUERY, {}),
  ]);

  const docs: RagDocument[] = [];

  for (const project of projects ?? []) {
    const technologies = (project.technologies ?? []).filter(Boolean);
    const skills = (project.skills ?? []).filter(Boolean);
    const title = project.title ?? "Untitled";
    const text = [
      `Project: ${title}`,
      project.dates ? `Dates: ${project.dates}` : "",
      `Status: ${project.active ? "Active" : "Completed"}`,
      technologies.length ? `Technologies: ${technologies.join(", ")}` : "",
      skills.length ? `Skills: ${skills.join(", ")}` : "",
      project.githubUrl ? `GitHub: ${project.githubUrl}` : "",
      project.websiteUrl ? `Live URL: ${project.websiteUrl}` : "",
      project.excerpt ? `Summary: ${project.excerpt}` : "",
      project.overview ? `Overview:\n${project.overview}` : "",
      project.architectureMarkdown
        ? `Architecture:\n${project.architectureMarkdown}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    docs.push({
      sourceType: "project",
      sourceId: project.slug,
      title: `Project: ${title}`,
      url: `/projects/${project.slug}`,
      text,
      metadata: {
        slug: project.slug,
        technologies,
        githubUrl: project.githubUrl ?? null,
        websiteUrl: project.websiteUrl ?? null,
      },
    });
  }

  for (const post of posts ?? []) {
    const tags = (post.tags ?? []).filter(Boolean);
    const title = post.title ?? "Untitled";
    const text = [
      `Blog Post: ${title}`,
      post.publishedAt ? `Published: ${post.publishedAt}` : "",
      tags.length ? `Tags: ${tags.join(", ")}` : "",
      post.excerpt ? `Excerpt: ${post.excerpt}` : "",
      post.bodyMarkdown ?? "",
    ]
      .filter(Boolean)
      .join("\n\n");

    docs.push({
      sourceType: "blog",
      sourceId: post.slug,
      title: `Blog: ${title}`,
      url: `/blog/${post.slug}`,
      text,
      metadata: { slug: post.slug, tags, publishedAt: post.publishedAt ?? null },
    });
  }

  return docs;
}
