//
//  SuperTuxKart - a fun racing game with go-kart
//  Copyright (C) 2026 SuperTuxKart-Team
//
//  This program is free software; you can redistribute it and/or
//  modify it under the terms of the GNU General Public License
//  as published by the Free Software Foundation; either version 3
//  of the License, or (at your option) any later version.
//
//  This program is distributed in the hope that it will be useful,
//  but WITHOUT ANY WARRANTY; without even the implied warranty of
//  MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
//  GNU General Public License for more details.
//
//  You should have received a copy of the GNU General Public License
//  along with this program; if not, write to the Free Software
//  Foundation, Inc., 59 Temple Place - Suite 330, Boston, MA  02111-1307, USA.

#ifndef HEADER_SIMPLE_JSON_HPP
#define HEADER_SIMPLE_JSON_HPP

#include <string>
#include <vector>

/**
 * Minimal zero-dependency JSON escaping and flat-payload extraction helpers
 * shared across WASM/Discord bridge and headless server code without pulling
 * a heavy JSON parser into `supertuxkart.wasm`.
 */
namespace SimpleJson
{
    /** Escapes a UTF-8 string for embedding inside a JSON string literal (RFC 8259). */
    std::string escape(const std::string& input);

    /** Extracts a flat string field (`"key": "..."`) from a JSON object string. */
    bool extractString(const std::string& json,
                       const std::string& key,
                       std::string& out);

    /** Extracts a flat integer field (`"key": 123`) from a JSON object string. */
    bool extractInt(const std::string& json,
                    const std::string& key,
                    int& out);

    /** Extracts a flat boolean field (`"key": true|false`) from a JSON object string. */
    bool extractBool(const std::string& json,
                     const std::string& key,
                     bool& out);

    /** Extracts a flat string array (`"key": ["a", "b"]`) from a JSON object string. */
    bool extractStringArray(const std::string& json,
                            const std::string& key,
                            std::vector<std::string>& out);

}   // namespace SimpleJson

#endif // HEADER_SIMPLE_JSON_HPP
