
import { test, expect } from '@playwright/test';
import { PropertyViewerPage } from '../pages/property-viewer.page';
import type { WetlandPopupExtraction } from '../models/WetlandDetails.model';

import * as fs from 'fs';
import * as path from 'path';

interface AddressTestData {
  featureId: string;
  address: string;
}

function projectRootPath(): string {
  return path.resolve(__dirname, '..');
}

function loadAddressTestData(): AddressTestData[] {
  const inputPath = path.join(
    projectRootPath(),
    'test-data',
    'address-input.json'
  );

  if (!fs.existsSync(inputPath)) {
    throw new Error(`Input JSON file not found: ${inputPath}`);
  }

  const fileContent = fs.readFileSync(inputPath, 'utf-8');
  const data: unknown = JSON.parse(fileContent);

  if (!Array.isArray(data) || data.length === 0) {
    throw new Error('Address-input.json contains no records.');
  }

  for (const item of data) {
    if (
      typeof item !== 'object' ||
      item === null ||
      typeof item.featureId !== 'string' ||
      item.featureId.trim() === '' ||
      typeof item.address !== 'string' ||
      item.address.trim() === ''
    ) {
      throw new Error(
        `Invalid input record: ${JSON.stringify(item)}`
      );
    }
  }

  console.log('Input JSON loaded successfully.');
  console.log('Total addresses:', data.length);

  return data as AddressTestData[];
}

test(
  'Find property parcel and extract intersecting wetland General tab',
  async ({ page }) => {
    test.setTimeout(300000);

    const baseUrl = process.env.BASE_URL;

    if (!baseUrl) {
      throw new Error(
        'BASE_URL is not configured. Check your environment configuration.'
      );
    }

    const addressRecords = loadAddressTestData();
    const viewer = new PropertyViewerPage(page);

    const diagnosticDirectory = path.join(
      projectRootPath(),
      'test-results',
      'diagnostics'
    );

    const outputDirectory = path.join(
      projectRootPath(),
      'test-results',
      'json'
    );

    fs.mkdirSync(diagnosticDirectory, { recursive: true });
    fs.mkdirSync(outputDirectory, { recursive: true });

    const runTimestamp = new Date().toISOString().replace(/\D/g, '');

    // Open the Wetlands Mapper application once.
    await viewer.open(baseUrl);

    for (const input of addressRecords) {
      console.log('\n========== START PROPERTY EXTRACTION ==========');
      console.log('Feature ID:', input.featureId);
      console.log('Address:', input.address);

      // STEP 1: Search for the address in the visible Wetlands Mapper UI.
      const mapLocation = await viewer.searchAddress(input.address);
      const geocodedPoint = mapLocation.diagnostic?.originalGeographicPoint;

      if (!geocodedPoint) {
        throw new Error(
          `The address search did not return map coordinates for: ${input.address}`
        );
      }

      // STEP 2: Find the actual property parcel.
      const parcel = await viewer.findParcelByAddress(
        input.address
      );

      expect(parcel.parcelId).not.toBe('');
      expect(parcel.geometry.rings.length).toBeGreaterThan(0);

      // STEP 3: Find wetlands intersecting the parcel polygon.
      const parcelWetlandFeatures =
        await viewer.getParcelWetlandIntersections(parcel);

      console.log(
        '\nIntersecting wetlands:',
        parcelWetlandFeatures.length
      );

      // STEP 4: Find and extract the nearest PUBHx feature to the address.
      const nearestPubhx = await viewer.findNearestPubhxWetland(
        geocodedPoint
      );
      const wetlandExtractions: WetlandPopupExtraction[] = [
        await viewer.extractGeneralTabForWetland(nearestPubhx)
      ];

      // STEP 5: Save the complete extraction result.
      const safeFeatureId = input.featureId.replace(
        /[^a-zA-Z0-9_-]/g,
        '_'
      );

      const output = {
        featureId: input.featureId,
        inputAddress: input.address,
        extractedAt: new Date().toISOString(),

        parcel,

        wetlandIntersection: {
          layerId: 1,
          layerName: 'Wetlands_CONUS_East',
          totalIntersectingWetlands: parcelWetlandFeatures.length,
          features: parcelWetlandFeatures
        },

        nearestWetland: nearestPubhx,
        wetlands: wetlandExtractions
      };

      const outputPath = path.join(
        outputDirectory,
        `${safeFeatureId}-${runTimestamp}.json`
      );

      fs.writeFileSync(
        outputPath,
        JSON.stringify(output, null, 2),
        'utf-8'
      );

      // Also preserve the GIS diagnostic information.
      const diagnosticPath = path.join(
        diagnosticDirectory,
        `parcel-lookup-${safeFeatureId}-${runTimestamp}.json`
      );

      fs.writeFileSync(
        diagnosticPath,
        JSON.stringify(output, null, 2),
        'utf-8'
      );

      console.log('\n========== EXTRACTION SUMMARY ==========');
      console.log('Parcel ID:', parcel.parcelId);
      console.log('Property:', parcel.propertyAddress);
      console.log(
        'Intersecting wetlands:',
        parcelWetlandFeatures.length
      );
      console.log('General tabs extracted:', wetlandExtractions.length);
      console.log('JSON output:', outputPath);
      console.log('=========================================');
    }
  }
);
