import { NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';

const RULES_PATH = path.join(process.cwd(), 'public', 'data', 'processed', 'competencia_rules.json');

export async function POST(req: Request) {
  try {
    const { roadName, competencia, notes } = await req.json();
    
    if (!fs.existsSync(RULES_PATH)) {
      fs.writeFileSync(RULES_PATH, JSON.stringify({ roads: [] }));
    }

    const data = JSON.parse(fs.readFileSync(RULES_PATH, 'utf-8'));
    
    // Update or add rule
    const existingIdx = data.roads.findIndex((r: any) => r.name === roadName.toUpperCase());
    if (existingIdx >= 0) {
      data.roads[existingIdx] = { name: roadName.toUpperCase(), competencia, notes };
    } else {
      data.roads.push({ name: roadName.toUpperCase(), competencia, notes });
    }

    fs.writeFileSync(RULES_PATH, JSON.stringify(data, null, 2));
    
    return NextResponse.json({ success: true, data });
  } catch (err) {
    console.error('Error saving competency:', err);
    return NextResponse.json({ success: false, error: 'Failed to save' }, { status: 500 });
  }
}
