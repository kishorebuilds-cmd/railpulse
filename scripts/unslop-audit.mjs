#!/usr/bin/env node
/**
 * Unslop UI Auditor (inspired by heydamir/unslop, CC BY 4.0)
 * Credit: Damir Sokolovsky (@heydamir) — https://github.com/heydamir/unslop
 *
 * Scans HTML/CSS files for common AI-generated UI "slop" tells across
 * color, type, icons, spacing, copy, effects, and motion.
 */
import fs from 'node:fs';
import path from 'node:path';

const RULES = [
  {
    id: 'gradient-surface',
    category: 'Color',
    label: 'Multi-hue gradient on chrome/surface',
    regex: /linear-gradient\([^)]*(?:--cyan|--indigo|#38bdf8|#818cf8|#3b82f6|#1e3a8a|purple|violet|pink)/gi,
    fix: 'Use one solid surface or accent token from the neutral ramp.',
  },
  {
    id: 'gradient-text',
    category: 'Type',
    label: 'Gradient text clip (-webkit-background-clip: text)',
    regex: /-webkit-background-clip\s*:\s*text/gi,
    fix: 'Use solid primary text color from the neutral ramp.',
  },
  {
    id: 'radial-wash',
    category: 'Color',
    label: 'Radial glow wash or dot-grid background',
    regex: /radial-gradient\(/gi,
    fix: 'Use a clean flat page background tinted subtly toward the product world.',
  },
  {
    id: 'glass-blur',
    category: 'Surfaces',
    label: 'Glassmorphism backdrop blur',
    regex: /backdrop-filter\s*:\s*blur/gi,
    fix: 'Use solid surface steps and subtle 8% hairlines instead.',
  },
  {
    id: 'heavy-weight',
    category: 'Type',
    label: 'Overly heavy font weight (700–900)',
    regex: /font-weight\s*:\s*(?:700|800|900)\b/gi,
    fix: 'Use weights 400 and 500 (600 max for rare emphasis); build hierarchy with size and color.',
  },
  {
    id: 'uppercase-tracked',
    category: 'Type',
    label: 'Uppercase tracked chrome label',
    regex: /text-transform\s*:\s*uppercase/gi,
    fix: 'Use sentence case at 0 or slight positive letter spacing.',
  },
  {
    id: 'pulse-motion',
    category: 'Motion',
    label: 'Looping pulse/ping/shimmer animation',
    regex: /animation\s*:\s*(?:pulse|ping|bounce|shimmer)/gi,
    fix: 'Remove decorative looping animations; keep motion functional.',
  },
  {
    id: 'transition-all',
    category: 'Motion',
    label: 'Catch-all transition: all',
    regex: /transition\s*:\s*all\b/gi,
    fix: 'Transition only specific properties (color, background-color, border-color, opacity, transform).',
  },
  {
    id: 'emoji-ui',
    category: 'Icons',
    label: 'Emoji used as UI icon or decoration',
    regex: /[🚆🛟🛏️🔔✨🚀🔥⚡💡🎉👋✓🤖✉️]/gu,
    fix: 'Replace emojis with clean 16px stroke-1.5 SVG line icons inheriting text color.',
  },
  {
    id: 'pill-overuse',
    category: 'Details',
    label: 'Full-pill radius (999px) outside avatars/dots',
    regex: /border-radius\s*:\s*999px/gi,
    fix: 'Use nested scale radii (6px tags, 8px controls, 12px cards, 16px panels).',
  },
  {
    id: 'hype-copy',
    category: 'Copy',
    label: 'Hype word or buzzword in UI copy',
    regex: /\b(?:supercharge|seamless|revolutionize|game-changing|magic link|ai-powered)\b/gi,
    fix: 'Use plain words describing what the action actually does (e.g. "email sign-in link").',
  },
];

export function auditMarkup(source, filePath = 'input.html') {
  const lines = source.split(/\r?\n/);
  const findings = [];

  for (const rule of RULES) {
    lines.forEach((lineText, idx) => {
      // Skip SVG path data lines and external font links
      if (lineText.includes('<path ') || lineText.includes('fonts.googleapis.com')) return;
      const matches = lineText.match(rule.regex);
      if (!matches) return;
      for (const m of matches) {
        findings.push({
          file: filePath,
          line: idx + 1,
          ruleId: rule.id,
          category: rule.category,
          label: rule.label,
          match: m,
          fix: rule.fix,
        });
      }
    });
  }

  const score = Math.max(0, 100 - findings.length * 4);
  const verdict =
    findings.length === 0
      ? 'CLEAN (No slop found)'
      : findings.length <= 5
        ? 'LIGHT SLOP (Polish recommended)'
        : 'HEAVY SLOP (Full 9-pass refactor recommended)';

  return { file: filePath, count: findings.length, score, verdict, findings };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  const targets = process.argv.slice(2);
  const files = targets.length > 0 ? targets : ['public/index.html'];
  let totalFindings = 0;

  for (const rel of files) {
    const abs = path.resolve(process.cwd(), rel);
    const content = fs.readFileSync(abs, 'utf8');
    const report = auditMarkup(content, rel);
    totalFindings += report.count;

    console.log(`\n=== Unslop Audit: ${report.file} ===`);
    console.log(`Score: ${report.score}/100 | Findings: ${report.count} | ${report.verdict}`);
    if (report.findings.length > 0) {
      const byCategory = {};
      for (const f of report.findings) {
        byCategory[f.category] = (byCategory[f.category] || 0) + 1;
      }
      console.log('By category:', byCategory);
      for (const f of report.findings.slice(0, 25)) {
        console.log(`  L${f.line} [${f.category}] ${f.label}: "${f.match}"`);
      }
      if (report.findings.length > 25) {
        console.log(`  ... and ${report.findings.length - 25} more finding(s).`);
      }
    }
  }

  console.log('\nCredit: Rules adapted from unslop by Damir Sokolovsky (@heydamir), CC BY 4.0 — https://github.com/heydamir/unslop');
  if (process.argv.includes('--strict') && totalFindings > 0) {
    process.exitCode = 1;
  }
}
