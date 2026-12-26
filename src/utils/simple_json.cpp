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

#include "utils/simple_json.hpp"

#include <cstdio>
#include <cstdlib>

namespace SimpleJson
{

// ----------------------------------------------------------------------------
std::string escape(const std::string& input)
{
    std::string out;
    out.reserve(input.size() + 8);
    for (unsigned char c : input)
    {
        switch (c)
        {
        case '"':  out += "\\\""; break;
        case '\\': out += "\\\\"; break;
        case '\b': out += "\\b";  break;
        case '\f': out += "\\f";  break;
        case '\n': out += "\\n";  break;
        case '\r': out += "\\r";  break;
        case '\t': out += "\\t";  break;
        default:
            if (c < 0x20)
            {
                char buf[8];
                std::snprintf(buf, sizeof(buf), "\\u%04x", (unsigned int)c);
                out += buf;
            }
            else
            {
                out.push_back((char)c);
            }
            break;
        }
    }
    return out;
}   // escape

// ----------------------------------------------------------------------------
bool extractString(const std::string& json,
                   const std::string& key,
                   std::string& out)
{
    std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    if (pos == std::string::npos) return false;
    pos = json.find(':', pos + needle.size());
    if (pos == std::string::npos) return false;
    pos++;
    while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t' ||
                                 json[pos] == '\n' || json[pos] == '\r'))
        pos++;
    if (pos >= json.size() || json[pos] != '"') return false;
    pos++;
    std::string result;
    while (pos < json.size())
    {
        char c = json[pos++];
        if (c == '\\' && pos < json.size())
        {
            char esc = json[pos++];
            if (esc == '"' || esc == '\\' || esc == '/') result.push_back(esc);
            else if (esc == 'n') result.push_back('\n');
            else if (esc == 'r') result.push_back('\r');
            else if (esc == 't') result.push_back('\t');
            else if (esc == 'b') result.push_back('\b');
            else if (esc == 'f') result.push_back('\f');
            else result.push_back(esc);
        }
        else if (c == '"')
        {
            out = result;
            return true;
        }
        else
        {
            result.push_back(c);
        }
    }
    return false;
}   // extractString

// ----------------------------------------------------------------------------
bool extractInt(const std::string& json,
                const std::string& key,
                int& out)
{
    std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    if (pos == std::string::npos) return false;
    pos = json.find(':', pos + needle.size());
    if (pos == std::string::npos) return false;
    pos++;
    while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t' ||
                                 json[pos] == '\n' || json[pos] == '\r'))
        pos++;
    char* end = nullptr;
    long val = std::strtol(json.c_str() + pos, &end, 10);
    if (end == json.c_str() + pos) return false;
    out = (int)val;
    return true;
}   // extractInt

// ----------------------------------------------------------------------------
bool extractBool(const std::string& json,
                 const std::string& key,
                 bool& out)
{
    std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    if (pos == std::string::npos) return false;
    pos = json.find(':', pos + needle.size());
    if (pos == std::string::npos) return false;
    pos++;
    while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t' ||
                                 json[pos] == '\n' || json[pos] == '\r'))
        pos++;
    if (json.compare(pos, 4, "true") == 0)
    {
        out = true;
        return true;
    }
    if (json.compare(pos, 5, "false") == 0)
    {
        out = false;
        return true;
    }
    return false;
}   // extractBool

// ----------------------------------------------------------------------------
bool extractStringArray(const std::string& json,
                        const std::string& key,
                        std::vector<std::string>& out)
{
    std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    if (pos == std::string::npos) return false;
    pos = json.find(':', pos + needle.size());
    if (pos == std::string::npos) return false;
    pos++;
    while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t' ||
                                 json[pos] == '\n' || json[pos] == '\r'))
        pos++;
    if (pos >= json.size() || json[pos] != '[') return false;
    pos++;
    out.clear();
    while (pos < json.size())
    {
        while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t' ||
                                     json[pos] == '\n' || json[pos] == '\r' ||
                                     json[pos] == ','))
            pos++;
        if (pos >= json.size() || json[pos] == ']')
            return true;
        if (json[pos] != '"')
            return false;
        pos++;
        std::string item;
        while (pos < json.size())
        {
            char c = json[pos++];
            if (c == '\\' && pos < json.size())
            {
                char esc = json[pos++];
                if (esc == '"' || esc == '\\' || esc == '/') item.push_back(esc);
                else if (esc == 'n') item.push_back('\n');
                else if (esc == 'r') item.push_back('\r');
                else if (esc == 't') item.push_back('\t');
                else item.push_back(esc);
            }
            else if (c == '"')
            {
                out.push_back(item);
                break;
            }
            else
            {
                item.push_back(c);
            }
        }
    }
    return false;
}   // extractStringArray

}   // namespace SimpleJson
