'use client';

import React, { useEffect, useState } from 'react';
import { MapContainer, TileLayer, GeoJSON } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';
import L from 'leaflet';

// Fix Leaflet icon issue in Next.js
const setupLeafletMarkers = () => {
  delete (L.Icon.Default.prototype as any)._getIconUrl;
  L.Icon.Default.mergeOptions({
    iconRetinaUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon-2x.png',
    iconUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon.png',
    shadowUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-shadow.png',
  });
};

const SAN_ANTONIO_CENTER: [number, number] = [-0.002, -78.448];

export default function CompetencyMap() {
  const [boundaryData, setBoundaryData] = useState<any>(null);
  const [roadData, setRoadData] = useState<any>(null);
  const [rules, setRules] = useState<any>(null);
  const [selectedFeature, setSelectedFeature] = useState<any>(null);
  const [isClient, setIsClient] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setIsClient(true);
    setupLeafletMarkers();
    loadData();
  }, []);

  const loadData = async () => {
    try {
      const MAP_DATA_URL = process.env.NEXT_PUBLIC_MAP_DATA_URL || 'http://localhost:2002';
      const [boundaryRes, roadsRes, rulesRes] = await Promise.all([
        fetch(`${MAP_DATA_URL}/boundary`),
        fetch(`${MAP_DATA_URL}/roads`),
        fetch(`${MAP_DATA_URL}/rules`)
      ]);

      const boundary = await boundaryRes.json();
      const roads = await roadsRes.json();
      const rulesData = await rulesRes.json();

      // Apply initial rules to roads
      roads.features = roads.features.map((f: any, idx: number) => {
        const name = (f.properties.NAM || '').toUpperCase();
        const rule = rulesData.roads.find((r: any) => name.includes(r.name));
        return {
          ...f,
          id: `road-${idx}`,
          properties: {
            ...f.properties,
            name: f.properties.NAM || 'Sin Nombre',
            competencia: rule ? rule.competencia : 'Desconocido',
            observaciones: rule ? rule.notes : ''
          }
        };
      });

      setBoundaryData(boundary);
      setRoadData(roads);
      setRules(rulesData);
      setLoading(false);
    } catch (err) {
      console.error('Error loading map data:', err);
      setLoading(false);
    }
  };

  const onEachRoad = (feature: any, layer: any) => {
    layer.on({
      click: (e: any) => {
        setSelectedFeature(feature);
        L.DomEvent.stopPropagation(e);
      },
      mouseover: (e: any) => {
        const l = e.target;
        l.setStyle({ weight: 8, opacity: 1 });
      },
      mouseout: (e: any) => {
        const l = e.target;
        l.setStyle(getRoadStyle(feature));
      }
    });
    layer.setStyle(getRoadStyle(feature));
  };

  const getRoadStyle = (feature: any) => {
    const comp = feature.properties.competencia;
    const isSelected = selectedFeature && selectedFeature.id === feature.id;
    
    let color = '#94a3b8'; // Gray
    let weight = isSelected ? 8 : 4;
    let opacity = 0.7;

    switch (comp) {
      case 'GAD': color = '#22c55e'; break; // Green
      case 'Municipio': color = '#eab308'; break; // Yellow
      case 'Prefectura': color = '#f97316'; break; // Orange
      case 'Gobierno Central': color = '#ef4444'; break; // Red
    }

    return { color, weight, opacity };
  };

  const handleUpdateCompetence = (newCompetence: string) => {
    if (!selectedFeature) return;
    
    const updatedFeatures = roadData.features.map((f: any) => {
      if (f.id === selectedFeature.id) {
        return { ...f, properties: { ...f.properties, competencia: newCompetence } };
      }
      return f;
    });

    setRoadData({ ...roadData, features: updatedFeatures });
    setSelectedFeature({ ...selectedFeature, properties: { ...selectedFeature.properties, competencia: newCompetence } });
  };

  const handleSave = async () => {
    if (!selectedFeature) return;
    
    try {
        const MAP_DATA_URL = process.env.NEXT_PUBLIC_MAP_DATA_URL || 'http://localhost:2002';
        const response = await fetch(`${MAP_DATA_URL}/save`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                roadName: selectedFeature.properties.name,
                competencia: selectedFeature.properties.competencia,
                notes: selectedFeature.properties.observaciones
            })
        });
        
        if (response.ok) {
            alert('Clasificación guardada correctamente');
        } else {
            alert('Error al guardar la clasificación');
        }
    } catch (err) {
        console.error('Error saving:', err);
        alert('Error de conexión al guardar');
    }
  };

  if (!isClient || loading) {
    return (
      <div className="h-screen w-full bg-slate-950 flex flex-col items-center justify-center text-white font-mono">
        <div className="w-16 h-16 border-4 border-blue-500 border-t-transparent rounded-full animate-spin mb-4"></div>
        <p className="animate-pulse text-blue-400">Procesando Cartografía de San Antonio...</p>
      </div>
    );
  }

  return (
    <div className="flex h-screen w-full overflow-hidden bg-slate-950">
      {/* Sidebar */}
      <div className="w-96 h-full bg-slate-900 border-r border-slate-800 p-6 overflow-y-auto text-slate-200 shadow-2xl z-10">
        <div className="flex items-center space-x-3 mb-6">
            <div className="w-10 h-10 bg-blue-600 rounded-lg flex items-center justify-center shadow-lg shadow-blue-900/20">
                <span className="font-bold text-white">2.0</span>
            </div>
            <div>
                <h1 className="text-lg font-bold text-white leading-tight">San Antonio Responde</h1>
                <p className="text-xs text-blue-400 font-medium tracking-wider uppercase">Mapeo de Competencias</p>
            </div>
        </div>

        {selectedFeature ? (
          <div className="space-y-6 animate-in fade-in slide-in-from-left-4 duration-300">
            <div className="p-4 bg-slate-800/50 rounded-xl border border-slate-700 backdrop-blur-sm">
              <h2 className="text-[10px] font-bold text-slate-500 uppercase tracking-widest mb-1">Calle / Elemento</h2>
              <p className="text-xl font-bold text-white">{selectedFeature.properties.name}</p>
              <div className="mt-2 flex space-x-2">
                  <span className="px-2 py-0.5 bg-slate-700 rounded text-[10px] font-bold text-slate-400 uppercase">ID: {selectedFeature.properties.IDVIA || 'N/A'}</span>
                  <span className="px-2 py-0.5 bg-slate-700 rounded text-[10px] font-bold text-slate-400 uppercase">Tipo: {selectedFeature.properties.TYP || 'Vía'}</span>
              </div>
            </div>

            <div className="space-y-3">
              <label className="text-xs font-bold text-slate-400 uppercase tracking-wider">Jurisdicción (Competencia)</label>
              <div className="grid grid-cols-1 gap-2">
                {[
                  { id: 'GAD', label: 'GAD Parroquial', color: 'bg-green-500', desc: 'Mantenimiento local y convenios' },
                  { id: 'Municipio', label: 'Municipio (Quito)', color: 'bg-yellow-500', desc: 'EPMMOP - Vías urbanas' },
                  { id: 'Prefectura', label: 'Prefectura (Pichincha)', color: 'bg-orange-500', desc: 'Vías rurales y provinciales' },
                  { id: 'Gobierno Central', label: 'Gobierno Central', color: 'bg-red-500', desc: 'MTOP - Red vial estatal' },
                ].map((item) => (
                  <button
                    key={item.id}
                    onClick={() => handleUpdateCompetence(item.id)}
                    className={`group flex items-center space-x-4 p-3 rounded-xl border transition-all duration-200 ${
                      selectedFeature.properties.competencia === item.id
                        ? 'bg-slate-800 border-blue-500 shadow-lg shadow-blue-900/10'
                        : 'bg-slate-800/30 border-slate-700 hover:border-slate-500 hover:bg-slate-800/60'
                    }`}
                  >
                    <div className={`w-4 h-4 rounded-full ${item.color} shadow-lg ${selectedFeature.properties.competencia === item.id ? 'ring-4 ring-blue-500/20' : ''}`}></div>
                    <div className="text-left">
                        <div className={`text-sm font-bold ${selectedFeature.properties.competencia === item.id ? 'text-white' : 'text-slate-300 group-hover:text-white'}`}>{item.label}</div>
                        <div className="text-[10px] text-slate-500">{item.desc}</div>
                    </div>
                  </button>
                ))}
              </div>
            </div>

            <div className="pt-2">
              <label className="text-xs font-bold text-slate-400 uppercase tracking-wider">Notas y Base Legal</label>
              <textarea
                className="w-full mt-2 bg-slate-800/50 border border-slate-700 rounded-xl p-3 text-sm text-slate-200 focus:ring-2 focus:ring-blue-500/50 outline-none h-32 resize-none transition-all"
                placeholder="Ej: Según Acuerdo Ministerial 025 o Convenio de Concurrencia..."
                value={selectedFeature.properties.observaciones || ''}
                onChange={(e) => {
                    const val = e.target.value;
                    setSelectedFeature({...selectedFeature, properties: {...selectedFeature.properties, observaciones: val}});
                }}
              ></textarea>
            </div>
            
            <button 
                onClick={handleSave}
                className="w-full py-3 bg-blue-600 hover:bg-blue-500 text-white rounded-xl font-bold transition-all shadow-lg shadow-blue-900/20 active:scale-[0.98]"
            >
              Guardar Clasificación
            </button>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center h-[60vh] text-center px-4 border-2 border-dashed border-slate-800 rounded-3xl animate-pulse">
            <div className="w-16 h-16 bg-slate-800 rounded-full flex items-center justify-center mb-4">
                <svg className="w-8 h-8 text-slate-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 20l-5.447-2.724A1 1 0 013 16.382V5.618a1 1 0 011.447-.894L9 7m0 13l6-3m-6 3V7m6 10l4.553 2.276A1 1 0 0021 18.382V7.618a1 1 0 00-.553-.894L15 4m0 13V4m0 0L9 7" /></svg>
            </div>
            <p className="text-slate-400 text-sm font-medium">Explora el mapa y selecciona una calle para visualizar o editar su competencia legal.</p>
          </div>
        )}

        <div className="mt-auto pt-8 border-t border-slate-800">
            <h3 className="text-[10px] font-bold text-slate-500 uppercase tracking-widest mb-4">Fuentes de Información</h3>
            <div className="space-y-3">
                <a href="https://gadsap.gob.ec" target="_blank" className="flex items-center text-[11px] text-slate-400 hover:text-blue-400 transition-colors">
                    <span className="w-2 h-2 bg-blue-500 rounded-full mr-2"></span> PDOT San Antonio 2024-2027
                </a>
                <a href="#" className="flex items-center text-[11px] text-slate-400 hover:text-blue-400 transition-colors">
                    <span className="w-2 h-2 bg-blue-500 rounded-full mr-2"></span> Resolución 0009-CNC-2014
                </a>
                <a href="#" className="flex items-center text-[11px] text-slate-400 hover:text-blue-400 transition-colors">
                    <span className="w-2 h-2 bg-blue-500 rounded-full mr-2"></span> Eje Vial DMQ (EPMMOP 2024)
                </a>
            </div>
        </div>
      </div>

      {/* Map Area */}
      <div className="flex-1 relative">
        <MapContainer
          center={SAN_ANTONIO_CENTER}
          zoom={15}
          zoomControl={false}
          style={{ height: '100%', width: '100%' }}
          className="z-0"
        >
          <TileLayer
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
            url="https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png"
          />
          
          {boundaryData && (
            <GeoJSON 
              data={boundaryData} 
              style={{
                color: '#3b82f6',
                weight: 2,
                fillColor: '#3b82f6',
                fillOpacity: 0.05,
                dashArray: '5, 10'
              }}
            />
          )}

          {roadData && (
            <GeoJSON 
              data={roadData} 
              onEachFeature={onEachRoad}
            />
          )}
        </MapContainer>
        
        {/* Map UI Elements */}
        <div className="absolute top-6 left-6 z-10 pointer-events-none">
            <div className="bg-slate-900/60 backdrop-blur-xl px-4 py-2 rounded-full border border-slate-700/50 shadow-2xl flex items-center space-x-4">
                <div className="flex items-center space-x-2">
                    <div className="w-2 h-2 bg-green-500 rounded-full"></div>
                    <span className="text-[10px] text-slate-300 font-bold uppercase">GAD</span>
                </div>
                <div className="flex items-center space-x-2">
                    <div className="w-2 h-2 bg-yellow-500 rounded-full"></div>
                    <span className="text-[10px] text-slate-300 font-bold uppercase">Municipio</span>
                </div>
                <div className="flex items-center space-x-2">
                    <div className="w-2 h-2 bg-orange-500 rounded-full"></div>
                    <span className="text-[10px] text-slate-300 font-bold uppercase">Prefectura</span>
                </div>
                <div className="flex items-center space-x-2">
                    <div className="w-2 h-2 bg-red-500 rounded-full"></div>
                    <span className="text-[10px] text-slate-300 font-bold uppercase">Central</span>
                </div>
            </div>
        </div>

        <div className="absolute top-6 right-6 z-10 flex flex-col space-y-3">
            <div className="bg-slate-900/80 backdrop-blur-md p-4 rounded-2xl border border-slate-700 shadow-2xl text-white text-xs w-56">
                <div className="font-bold mb-3 flex items-center justify-between">
                    <span>Estado de Datos</span>
                    <span className="px-2 py-0.5 bg-green-500/20 text-green-400 rounded text-[9px]">EN VIVO</span>
                </div>
                <div className="space-y-2 opacity-80">
                    <div className="flex justify-between">
                        <span>Límites Parroquiales:</span>
                        <span className="font-mono text-blue-400">OK</span>
                    </div>
                    <div className="flex justify-between">
                        <span>Red Vial DMQ:</span>
                        <span className="font-mono text-blue-400">{roadData?.features.length || 0} vías</span>
                    </div>
                    <div className="flex justify-between">
                        <span>Reglas Legales:</span>
                        <span className="font-mono text-blue-400">{rules?.roads.length || 0}</span>
                    </div>
                </div>
            </div>

            <div className="bg-blue-600 p-3 rounded-2xl shadow-xl shadow-blue-900/20 flex items-center justify-center cursor-pointer hover:bg-blue-500 transition-colors pointer-events-auto group">
                <svg className="w-5 h-5 text-white group-hover:scale-110 transition-transform" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" /></svg>
                <span className="ml-2 text-[10px] font-bold text-white uppercase tracking-wider">Exportar GeoJSON</span>
            </div>
        </div>
      </div>
    </div>
  );
}
