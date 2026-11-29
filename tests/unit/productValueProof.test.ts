import { describe, expect, it } from 'vitest';
import {
  buildProductValueProof,
  buildProductValueSampleCsv,
  PRODUCT_VALUE_SAMPLE_LABEL,
  productValueProofJson,
  UNSPECIFIED_JURISDICTION_LABEL,
} from '../../src/lib/productValueProof';

const pad2 = (value: number) => String(value).padStart(2, '0');

function buildLocalClockKwhCsv(rowCount: number): string {
  const lines = ['timestamp,kwh'];
  const startMs = new Date(2026, 6, 15, 14, 0).getTime();
  for (let index = 0; index < rowCount; index += 1) {
    const stamp = new Date(startMs + index * 15 * 60 * 1000);
    lines.push(
      `${stamp.getFullYear()}-${pad2(stamp.getMonth() + 1)}-${pad2(stamp.getDate())} ${pad2(stamp.getHours())}:${pad2(stamp.getMinutes())},15`,
    );
  }
  return lines.join('\n');
}

function buildIesoRawCsv(hours: number): string {
  const lines = ['Date,Hour,Market Demand,Ontario Demand'];
  for (let index = 0; index < hours; index += 1) {
    const day = Math.floor(index / 24) + 1;
    lines.push(
      `2026-01-${pad2(day)},${(index % 24) + 1},${19000 + (index % 50)},${18500 + (index % 50)}`,
    );
  }
  return lines.join('\n');
}

describe('product-value proof workflow', () => {
  it('builds a browser-local sample proof without retaining raw CSV values', () => {
    const proof = buildProductValueProof({
      csvText: buildProductValueSampleCsv(),
      sourceLabel: PRODUCT_VALUE_SAMPLE_LABEL,
      generatedAt: '2026-11-27T00:00:00.000Z',
    });

    expect(proof.parsed.errors).toEqual([]);
    expect(proof.forecastPackage).not.toBeNull();
    expect(proof.descriptor?.title).toContain('region-neutral');
    expect(proof.parsed.source_unit).toBe('demand_mw');
    expect(proof.benchmarkAppendix).toContain('Input unit provenance');
    expect(proof.benchmarkAppendix).toContain('no Ontario or Alberta measurements');
    expect(proof.forecastCsv).toContain('# Jurisdiction: Region-neutral synthetic demo');
    expect(proof.forecastCsv).toContain('Filing export: not generated');
    expect(proof.report.retained_raw_values).toBe(false);
    expect(proof.checks.find((check) => check.id === 'privacy')?.status).toBe('pass');
    expect(productValueProofJson(proof)).not.toContain('FDR-');
    expect(productValueProofJson(proof)).toContain('reviewer_acceptance_checklist');
    const sidecar = productValueProofJson(proof);
    expect(sidecar).toContain('source_unit');
    expect(sidecar).toContain('Region-neutral synthetic demo');
    expect(sidecar).toContain('no Ontario or Alberta measurements');
  });

  it('carries interval conversion provenance into JSON and the rendered descriptor', () => {
    const proof = buildProductValueProof({
      csvText: [
        'timestamp,usage_kwh',
        '2025-01-01T00:00:00.000Z,15',
        '2025-01-01T00:15:00.000Z,15',
        '2025-01-01T00:30:00.000Z,15',
      ].join('\n'),
      sourceLabel: 'Uploaded CSV (browser-only)',
      generatedAt: '2026-11-27T00:00:00.000Z',
    });

    expect(proof.forecastPackage).not.toBeNull();
    expect(proof.parsed.source_unit).toBe('kwh');
    expect(proof.parsed.inferred_interval_minutes).toBe(15);
    expect(proof.parsed.conversion_method).toBe('kwh_to_average_kw_to_mw');
    expect(productValueProofJson(proof)).toContain('kwh_to_average_kw_to_mw');
    expect(proof.descriptor?.sections.some((section) => section.heading === 'Input unit provenance')).toBe(true);
    expect(proof.benchmarkAppendix).toContain('Inferred interval (minutes): 15');
  });

  it('surfaces ambiguous local-clock timezone warnings without blocking the proof', () => {
    const proof = buildProductValueProof({
      csvText: [
        'timestamp,kwh',
        '2026-07-15 14:00,15',
        '2026-07-15 14:15,15',
      ].join('\n'),
      sourceLabel: 'Uploaded CSV (browser-only)',
      generatedAt: '2026-11-27T00:00:00.000Z',
    });

    expect(proof.forecastPackage).not.toBeNull();
    expect(proof.checks.find((check) => check.id === 'schema')?.status).toBe('review');
    expect(proof.checks.find((check) => check.id === 'schema')?.detail).toContain(
      'timezone_ambiguous',
    );
    expect(proof.benchmarkAppendix).toContain('Warning:');
    expect(productValueProofJson(proof)).toContain('timezone_ambiguous');
  });

  it('blocks the forecast package for an invalid CSV while preserving screening output', () => {
    const proof = buildProductValueProof({
      csvText: 'email,formula\nowner@example.com,=SUM(A1:A2)\n',
      sourceLabel: 'Uploaded CSV (browser-only)',
      generatedAt: '2026-11-27T00:00:00.000Z',
    });

    expect(proof.forecastPackage).toBeNull();
    expect(proof.checks.find((check) => check.id === 'schema')?.status).toBe('blocked');
    expect(proof.report.direct_identifier_findings.length).toBeGreaterThan(0);
    expect(proof.report.spreadsheet_formula_findings.length).toBeGreaterThan(0);
    expect(productValueProofJson(proof)).not.toContain('owner@example.com');
  });

  it('never labels a non-sample kWh upload as Ontario and aggregates timezone warnings', () => {
    const proof = buildProductValueProof({
      csvText: buildLocalClockKwhCsv(1344),
      sourceLabel: 'Uploaded CSV (browser-only)',
      generatedAt: '2026-11-29T00:00:00.000Z',
    });

    expect(proof.parsed.errors).toEqual([]);
    expect(proof.forecastPackage).not.toBeNull();
    expect(proof.forecastPackage?.jurisdiction).toBe(UNSPECIFIED_JURISDICTION_LABEL);

    // P1-1: one counted summary warning instead of 1,344 per-row lines.
    const tzWarnings = proof.parsed.warnings.filter((warning) =>
      warning.includes('timezone_ambiguous'),
    );
    expect(tzWarnings.length).toBe(1);
    expect(tzWarnings[0]).toContain('1,344');
    expect(tzWarnings[0]).not.toMatch(/Row \d+:/);

    // P0-1: zero Ontario jurisdiction leakage in every buyer-facing artifact.
    const sidecar = productValueProofJson(proof);
    const descriptorText = JSON.stringify(proof.descriptor);
    for (const artifact of [proof.forecastCsv ?? '', proof.benchmarkAppendix ?? '', sidecar, descriptorText]) {
      expect(artifact).not.toContain('Jurisdiction: Ontario');
      expect(artifact).not.toContain('"jurisdiction": "Ontario"');
      expect(artifact).not.toContain('ON-FEEDER-1');
    }
    expect(sidecar).toContain(UNSPECIFIED_JURISDICTION_LABEL);
    expect(proof.forecastCsv).toContain('not specified');
    expect(descriptorText).toContain(UNSPECIFIED_JURISDICTION_LABEL);
  });

  it('keeps IESO-format uploads honestly labeled as Ontario', () => {
    const proof = buildProductValueProof({
      csvText: buildIesoRawCsv(24 * 30),
      sourceLabel: 'Uploaded CSV (browser-only)',
      generatedAt: '2026-11-29T00:00:00.000Z',
    });

    expect(proof.parsed.format_evidence).toBe('ieso_format_detected');
    expect(proof.forecastPackage).not.toBeNull();
    expect(proof.forecastPackage?.jurisdiction).toBe('Ontario');
    expect(proof.forecastCsv).toContain('# Jurisdiction: Ontario');
    expect(productValueProofJson(proof)).toContain('"jurisdiction": "Ontario"');
  });

  it('uses UNSPECIFIED-FEEDER-1 in non-IESO scenarios and ON-FEEDER-1 for IESO', () => {
    const generic = buildProductValueProof({
      csvText: buildLocalClockKwhCsv(96),
      sourceLabel: 'Uploaded CSV (browser-only)',
      generatedAt: '2026-11-29T00:00:00.000Z',
    });
    expect(generic.forecastPackage?.scenario.large_point_loads?.[0]?.geography_id).toBe(
      'UNSPECIFIED-FEEDER-1',
    );
    expect(generic.forecastPackage?.scenario.industrial_opt_outs?.[0]?.geography_id).toBe(
      'UNSPECIFIED-FEEDER-1',
    );

    const ieso = buildProductValueProof({
      csvText: buildIesoRawCsv(24 * 30),
      sourceLabel: 'Uploaded CSV (browser-only)',
      generatedAt: '2026-11-29T00:00:00.000Z',
    });
    expect(ieso.forecastPackage?.scenario.large_point_loads?.[0]?.geography_id).toBe('ON-FEEDER-1');
    expect(ieso.forecastPackage?.scenario.industrial_opt_outs?.[0]?.geography_id).toBe(
      'ON-FEEDER-1',
    );
  });

  it('keeps the benchmark appendix identity in sanitized non-IESO artifacts', () => {
    const proof = buildProductValueProof({
      csvText: buildLocalClockKwhCsv(96),
      sourceLabel: 'Uploaded CSV (browser-only)',
      generatedAt: '2026-11-29T00:00:00.000Z',
    });

    // Regression: the benchmark appendix must not be mislabeled as a planning pack.
    expect(proof.benchmarkAppendix).toContain(
      'Utility benchmark appendix (jurisdiction not specified',
    );
    expect(proof.benchmarkAppendix).not.toContain('Utility planning pack');
    expect(proof.benchmarkAppendix).not.toContain(
      `${UNSPECIFIED_JURISDICTION_LABEL} utility benchmark appendix`,
    );

    // The planning pack descriptor title carries its own correct rewrite.
    expect(proof.descriptor?.title).toContain('Utility planning pack (jurisdiction not specified');

    // The 'utility planning lane' assumption sentence is rewritten in narrative artifacts.
    expect(proof.forecastCsv).toContain('Jurisdiction-unverified utility planning lane');
    expect(proof.forecastCsv).not.toContain(`${UNSPECIFIED_JURISDICTION_LABEL} utility planning lane`);
    expect(proof.benchmarkAppendix).toContain('Jurisdiction-unverified utility planning lane');

    // The bare JSON jurisdiction value survives verbatim — only suffixed phrases are rewritten.
    const sidecar = productValueProofJson(proof);
    expect(sidecar).toContain(`"jurisdiction": "${UNSPECIFIED_JURISDICTION_LABEL}"`);
    expect(sidecar).not.toContain(`${UNSPECIFIED_JURISDICTION_LABEL} utility planning pack`);
  });

  it('keeps the sample path region-neutral', () => {
    const proof = buildProductValueProof({
      csvText: buildProductValueSampleCsv(),
      sourceLabel: PRODUCT_VALUE_SAMPLE_LABEL,
      generatedAt: '2026-11-29T00:00:00.000Z',
    });

    expect(proof.forecastPackage).not.toBeNull();
    expect(proof.forecastCsv).toContain('# Jurisdiction: Region-neutral synthetic demo');
    expect(proof.forecastCsv).not.toContain('# Jurisdiction: Ontario');
    expect(productValueProofJson(proof)).toContain('Region-neutral synthetic demo');
    expect(productValueProofJson(proof)).not.toContain('"jurisdiction": "Ontario"');
  });
});
